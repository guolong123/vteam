import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { validateArtifactDeclaration } from '../artifacts/artifacts.service';
import { ArtifactsService } from '../artifacts/artifacts.service';
import {
  DEFAULT_TASK_WORK_DIR,
  taskDirOf,
  teamDirOf,
} from '../tasks/work-dir.util';
import { FileStorageService } from '../uploads/uploads.service';
import {
  CHANNEL_TYPE,
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
  SESSION_STATUS,
} from '../common/constants/event.constants';
import { IdGeneratorService } from '../common/id-generator';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import { parseDisciplineRules } from '../common/discipline-rules';
import {
  AGENT_KEY_PATTERN,
  type VteamAgentName,
} from '../common/constants/agent.constants';
import {
  canonicalizeCorrection,
  ExecutionPolicyService,
  resolveConstantPolicySource,
  type AgentToolState,
} from '../execution-policies/execution-policy.service';
import { capabilityMatrixToToolStates } from '../common/constants/platform-capability.constants';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { WORKER_STATUS } from '../workers/workers.constants';
import { SessionLifecycleService } from '../workers/session-lifecycle.service';
import { SessionMigrationService } from '../workers/session-migration.service';
import { SessionTurnsService } from '../workers/session-turns.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { isMemberSessionScope } from '../workers/session-scope';
import { SESSION_TURN_STATUS } from '../workers/global-session.constants';
import {
  ExecuteAttachment,
  isWorkerSessionInvalid,
  WorkerClient,
  WorkerEndpointRef,
  WorkerUnavailableException,
} from '../workers/worker.client';
import {
  AgentStatusPayload,
  SessionActivityPayload,
  TaskCompletedPayload,
  WorkerEventIngress,
} from '../workers/worker-event.ingress';
import {
  AssignmentRequirement,
  workerAgentPoliciesStale,
  workerSupportsAgentPolicies,
  WorkersService,
} from '../workers/workers.service';
import { MessageReceiptsService } from './message-receipts.service';
import {
  ExternalQuestionLedgerService,
  buildExternalQuestionListBlock,
} from './external-question-ledger.service';
import {
  DispatchRequest,
  DispatchResult,
  MessageDispatcher,
} from './message-dispatcher';
import { inferErrorType, isQuotaError } from '../workers/infer-error-type';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { AUDIT_LOG_ACTIONS } from '../audit-logs/audit-logs.constants';
import {
  hasRenderableContent,
  isStaleToolOnlyContent,
  stripInjectedPromptParts,
} from './message-parts';
import { normalizeMessageAttachments } from './message-attachments';
import {
  AGENT_QUESTION_KINDS,
  AGENT_QUESTION_STATUS,
} from '../questions/questions.constants';
import {
  TRIGGER_KIND,
  buildTriggerDedupKey,
} from '../common/constants/trigger.constants';
import {
  TriggerFireContext,
  TriggerOutcome,
  TriggerService,
} from '../timers/trigger.service';
import { sortMemoriesByImportance } from '../memories/memory-importance';

/** 消息主键前缀：与 ChatService 共享 IdGeneratorService 的 'm' 计数（重启续号同源）。 */
const MESSAGE_ID_PREFIX = 'm';

/** task_events 主键前缀（与 tasks.service / worker-event.ingress 同源）。 */
const TASK_EVENT_ID_PREFIX = 'te';

/**
 * 异常终止通知（缺陷 5）的幂等探针窗口与扫描行数：
 * 进程重启后内存去重失效，靠群聊内同 (sessionId, 终止类型) 标记扫描兜底；
 * 窗口取 30min（覆盖事件重投递/断线重连的典型间隔），窗口过后允许新一轮终止再通知。
 */
const TERMINATION_NOTICE_WINDOW_MS = 30 * 60 * 1000;
const TERMINATION_NOTICE_SCAN_LIMIT = 100;

/**
 * 基础设施类失败：worker 的心跳还在，但 opencode serve 不可达/请求被 abort
 * （watchdog 已把它标 degraded）。这类失败重试无意义，要等 serve 恢复后再唤醒会话。
 */
function isInfraFailure(error: string): boolean {
  return /fetch failed|请求超时|ECONNREFUSED|ECONNRESET|socket hang up|serve 不可达|HTTP 50[23]|aborted/i.test(
    error,
  );
}

// ==================================================================
// 用量落库（token-usage-stats Todo 3 usage-sink）
//
// 落库点在 `handleTeamTaskCompleted` 的**频道解析之后、消息落库之前**：用量事实与
// 「这条回复要不要落成 message 行」无关（群聊回退分支不建 message 行，模型照样被
// 调用过），而消息落库是主链路、绝不能被统计写入拖垮 —— recordModelUsage 自带
// try/catch，任何失败只 logger.warn 后返回，调用点不做任何错误传播。
//
// ── 幂等键（本 todo 的红线）────────────────────────────────────────
// 同一轮完成有**两个生产者**：① ingress `POST /workers/:id/events`（worker 主动推，
// worker-event.ingress.handleTaskCompleted）；② dispatcher 自持轮询
// （handlePolledCompletion）。内存 `completedSessions` 只挡同进程顺序到达，进程重启
// 或多副本下即失效 ⇒ 必须由 **DB 唯一约束**兜底，否则同一轮用量记两遍（计费口径直
// 接翻倍）。
//
// 所选自然键：**step-finish part 的 opencode part id**（回退其 messageID，再回退
// 「会话+任务+用量指纹+正文指纹」）。读事件体后确认的理由：
//   1. 该字段确实存在于两个生产者的输入里：ingress 路径 `payload.parts`（worker 原样
//      上送 assistant parts）与轮询路径的 step-finish part，读的是同一份 serve 数据
//      ⇒ 同一轮完成跨生产者算出同一个键；
//   2. **不能**用 `sessionId + taskId`：团队直聊 taskId 恒为 ''，而 sessions 按
//      (teamId, teamMemberId) 复用同一会话（uk_sessions_team_member 的 STORED 生成列
//      team_member_key）⇒ 同会话多轮会撞键，把后续轮次的用量整轮吞掉。
//
// ── 为什么把幂等键编码进主键，而不是另加 dedupKey 唯一列 ──────────
// model_usages 的 DB 唯一约束**只有主键 id**：Wave 1 冻结的 schema 与迁移
// 20261010010000_model_usage 只建了三个 `@@index` + PRIMARY KEY，无任何 `@@unique`
// 列，且 prisma/model-usage.migration.spec.ts 双向钉死了列集合与索引集合（改动它
// 等于回退 Wave 1 已验收的契约）。故把自然键摘要成 `id = 'us_' + sha256(键)[0:32]`：
// 重复投递 → 主键冲突（P2002）→ 记 debug 后忽略。这仍是**DB 唯一约束仲裁**，不是先
// 查后写，无需改 schema/migration。
// 连带后果：id 不再是 `us_` + 计数器序号，故本类**不调** resyncIdPrefix —— 本类内
// 没有「用量前缀（us）的 id 生成调用点」，计数器归零撞主键那一类事故在本表不可能
// 发生（common/id-resync.guard.spec.ts 的「生成点须有 resync」方向天然满足）。
// ==================================================================

/** 用量行主键前缀。 */
const MODEL_USAGE_ID_PREFIX = 'us';

/**
 * 「模型未知」哨兵串——必须与 worker 侧 `UNKNOWN_MODEL_KEY`
 * （worker/src/protocol/worker-protocol.ts）**逐字节一致**：worker 与 server 之间没有
 * 共享 import 路径，两端各定义一份常量。事件体缺 model / 非串 / 空串时落本值，使
 * 「未知」在聚合里是一个可辨识的分组，而不是混进真实模型名（空串会被当成真模型）。
 */
export const UNKNOWN_MODEL_KEY = 'unknown';

export interface UsageTokenCounts {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

function usageTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

/**
 * `payload.tokens`（worker `ServeTokens` 权威形状，见
 * worker/src/driver/v1-driver.ts `{total,input,output,reasoning,cache:{read,write}}`）
 * → 六计数。worker 的 step-finish 用量是 best-effort 上报，缺字段/NaN/负数都出现过；
 * 逐字段 `Number.isFinite` 校验后归零，**脏数据归零不断链**——绝不让一行统计因某个
 * 字段缺失而整条写不进去。
 *
 * ## `totalTokens` 的兜底（token-usage-accuracy 修复）
 *
 * 上游**从不给 `total`**：v1 的 step-finish 与 v2 wire 的 `tokens` 都没有该字段
 * （`worker/src/driver/v2-driver.ts` 明写「v2 无 total，不造数」），worker 侧也是
 * 逐字段累加、不合成 total。所以 `bag.total` 恒缺 ⇒ 原实现把它落成 0 ⇒
 * `model_usages.total_tokens` **全表为 0**（线上实测 125/125 行都是 0）。
 *
 * 后果是**下游全部读这一列**：`usage.service` 的 `_sum.totalTokens`、前端
 * `TeamStatsTab` 的「Token 总数」卡与 Top 分布条、缓存命中率分母——全都把 0 当成
 * 「没用量」显示。用户看到的「token 偏小 / 统计不全」有一半来自这里。
 *
 * 修复口径：**上游给了 total 就用它（尊重上游）**；没给则由五个分量求和兜底。
 * 这样既有值的宿主行为不变，缺 total 的宿主自动得到正确总量，且与
 * 「总量 = 五元组之和」这一唯一口径对齐（不存在两个来源打架）。
 */
export function parseUsageTokens(raw: unknown): UsageTokenCounts {
  const bag = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<
    string,
    unknown
  >;
  const cache = (
    typeof bag.cache === 'object' && bag.cache !== null ? bag.cache : {}
  ) as Record<string, unknown>;
  const inputTokens = usageTokenCount(bag.input);
  const outputTokens = usageTokenCount(bag.output);
  const reasoningTokens = usageTokenCount(bag.reasoning);
  const cacheReadTokens = usageTokenCount(cache.read);
  const cacheWriteTokens = usageTokenCount(cache.write);
  const upstreamTotal = usageTokenCount(bag.total);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    // 上游给（且非 0）→ 用上游；否则五元组求和（求和也全 0 ⇒ 0，语义仍是「无用量」）。
    totalTokens:
      upstreamTotal > 0
        ? upstreamTotal
        : inputTokens +
          outputTokens +
          reasoningTokens +
          cacheReadTokens +
          cacheWriteTokens,
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * step-finish part 的稳定标识：opencode part id 优先，其次承载它的 message id。两者
 * 都只认非空字符串——空串当缺失处理，否则所有缺 part 的完成会撞同一个键。
 */
function findStepFinishPartKey(parts: unknown): string | null {
  if (!Array.isArray(parts)) {
    return null;
  }
  for (const raw of parts) {
    if (typeof raw !== 'object' || raw === null) {
      continue;
    }
    const part = raw as Record<string, unknown>;
    if (part.type !== 'step-finish') {
      continue;
    }
    const partId = typeof part.id === 'string' ? part.id.trim() : '';
    if (partId) {
      return `part:${partId}`;
    }
    const messageId =
      typeof part.messageID === 'string' ? part.messageID.trim() : '';
    if (messageId) {
      return `message:${messageId}`;
    }
  }
  return null;
}

/**
 * 本轮完成的**自然幂等键**（跨生产者稳定）：优先 step-finish part id；parts 缺失
 * （老 worker / 事件体裁剪）时回退「会话+任务+用量指纹+正文指纹」——两个生产者对
 * 同一轮完成用同一套聚合与同一份 step-finish 数据，回退串同样相同；不同轮次只要用量
 * 或正文有别即区分开。
 */
export function usageCompletionDedupKey(args: {
  sessionId: string | null;
  taskId: string | null;
  parts: unknown;
  tokens: unknown;
  cost: unknown;
  text: unknown;
}): string {
  const finishKey = findStepFinishPartKey(args.parts);
  if (finishKey !== null) {
    return finishKey;
  }
  const counts = parseUsageTokens(args.tokens);
  return [
    'tally',
    args.sessionId ?? '',
    args.taskId ?? '',
    `${counts.totalTokens}/${counts.inputTokens}/${counts.outputTokens}`,
    typeof args.cost === 'number' && Number.isFinite(args.cost)
      ? String(args.cost)
      : '',
    sha256Hex(typeof args.text === 'string' ? args.text : '').slice(0, 16),
  ].join('|');
}

/** 幂等行主键 `us_` + sha256(自然键)[0:32]：128 bit 摘要，本表量级下碰撞可忽略。 */
export function modelUsageRowId(dedupKey: string): string {
  return `${MODEL_USAGE_ID_PREFIX}_${sha256Hex(dedupKey).slice(0, 32)}`;
}

/** Prisma P2002（MySQL 侧 ER_DUP_ENTRY / 1062）判定——幂等去重是它的唯一用途。 */
function isUniqueConstraintViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return code === 'P2002' || code === 'ER_DUP_ENTRY';
}

/** 首次 bind 的 instanceRef 占位（opencode 会话尚未创建；第二次 bind 写入真实 sessionId）。 */
export const PENDING_INSTANCE_REF = 'pending';

/**
 * 派发执行分类（plan-review-execution-gates Todo 4，门禁分类依据）。
 *
 * - execution：计划执行派发（默认）——任务维度下比对冻结计划哈希，过期即抛错；
 *   review/nudge/wake 豁免。
 * - review：评审派发；nudge：催办；wake：内部唤醒/轮次通知——三者永不经过
 *   计划门禁，且永不写入账本行。
 */
export type DispatchExecutionKind = 'execution' | 'review' | 'nudge' | 'wake';

/**
 * vteam 注册的 opencode agent 名全集（`vteam-<role>`）。
 * 与 Todo 2 的 `VteamAgentName` + `ROLE_BOUNDARIES` 键严格一致（单一命名空间来源）。
 */
const VTEAM_AGENT_NAMES: readonly VteamAgentName[] = [
  'vteam-product',
  'vteam-architect',
  'vteam-developer',
  'vteam-tester',
  'vteam-project_manager',
  'vteam-librarian',
];

/**
 * 是否为 vteam 注册的 opencode agent 名（Todo 4）。
 * 仅已知角色命名空间（`vteam-<role>`）才注入【职责边界】段；
 * 未知 agent 名 → false，调用方省略 boundarySection（保持基线输出字节不变）。
 */
export function isVteamAgentName(x: unknown): x is VteamAgentName {
  return (
    typeof x === 'string' &&
    (VTEAM_AGENT_NAMES as readonly string[]).includes(x)
  );
}

/**
 * 由 Agent 的绑定 key（`agents.agent_key`）解析 opencode agent 名
 * （`agentKey` → `vteam-<agentKey>`，vteam-custom-agent-opencode Todo 4）。
 * 目标成员的 Agent 行按 key 解析；未知/空 key 返回 null
 * （调用方据此省略 boundarySection，与引入前逐字节一致）。
 */
export function agentKeyToVteamAgentName(
  agentKey: string | null | undefined,
): VteamAgentName | null {
  if (!agentKey) {
    return null;
  }
  const candidate = `vteam-${agentKey}`;
  return isVteamAgentName(candidate) ? candidate : null;
}

/**
 * 由 Agent 行解析策略 agent 候选名（vteam-custom-agent-opencode Todo 4；
 * agent-role-decommission todo 10 收窄为规则 4）。
 *
 * 唯一来源 `agentKey` → `vteam-<agentKey>`（模板行 `agentKey = role`，与引入前同值）；
 * `agentKey` 缺席/非法（`AGENT_KEY_PATTERN` 未命中 → 视为缺席，绝不拼出非法 agent 名）
 * 时返回 **null**——不做任何按名回退（`Agent.role` 列已随 todo 7 删除）。
 * 该收窄即 todo 1 声明的规则 4（无 `agentKey` 者无策略候选），调用方据此回退现状：
 * 省略 `agent` 键（由引擎默认 agent 执行）。
 * 纯函数；worker 能力位门控由调用方执行（此处不判定）。
 */
export function resolvePolicyAgentCandidate(
  row: { agentKey?: string | null } | null | undefined,
): string | null {
  const key = row?.agentKey;
  if (typeof key === 'string' && new RegExp(AGENT_KEY_PATTERN).test(key)) {
    return `vteam-${key}`;
  }
  return null;
}

/**
 * 装配用「角色」标签（agent-role-decommission todo 10）：仅当 `agentKey` 命中内置
 * vteam 注册名空间（`agentKeyToVteamAgentName` 即 `vteam-<agentKey>` ∈ `VTEAM_AGENT_NAMES`）
 * 时返回其 key——模板行 `agentKey = role`，与旧 `Agent.role` 值逐字节一致；
 * 自定义/克隆（如 `myagent`）与缺席 → 空串（旧 `Agent.role` 为 null，`?? ''` 后即空串）。
 *
 * **不读取任何 DB 列**：本函数是身份行（`buildSystemInstructions`）与团队成员名册行的
 * 唯一标签来源，两者都只消费该 key-derived 值。
 */
export function roleLabelOfAgentKey(
  agentKey: string | null | undefined,
): string {
  if (!agentKey) {
    return '';
  }
  return agentKeyToVteamAgentName(agentKey) ? agentKey : '';
}

/**
 * 解析出的策略 `correction`（层② guard 越界纠正数据）。
 *
 * 字段故意声明为 `unknown`：数据源是 DB `config.correction`（任意 JSON），此处做
 * 运行时收敛而非信任 DB 形状（与 `execution-policy.service.ts` 的防御式解析一致）。
 * 形如 `{scopeSummary, handoff, denyTemplate}`——`denyTemplate` 由 worker guard 消费，
 * 本渲染器只用 `scopeSummary` + `handoff`。
 */
export interface BoundaryCorrection {
  scopeSummary?: unknown;
  handoff?: unknown;
  denyTemplate?: unknown;
}

/** `handoff` 收敛为 `Record<string,string>`：非对象/非字符串值丢弃，保留键声明序。 */
function normalizeHandoff(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [scope, target] of Object.entries(value)) {
    if (typeof target === 'string' && target.length > 0) {
      out[scope] = target;
    }
  }
  return out;
}

/**
 * 由解析出的策略 `correction` 渲染【职责边界】提示段（Todo 4，vteam-role-behavior-abstraction
 * Todo 11 改由策略提供）。
 *
 * 纯函数：`scopeSummary` 缺席/非字符串/空串 → 返回空串（调用方不注入，无边界时系统
 * 提示字节不变）；否则输出
 * `【职责边界】<scopeSummary>\n越界处理：超出上述职责范围的请求必须拒绝（不要执行），
 * 说明你的职责边界，并通过 vteam_notify_agent 或群聊 @ 转交对应角色（<scope→target、…>）。`
 * `handoff` 为空/缺失时**省略括号**（收尾为「…转交对应角色。」）——PM 的 `handoffTo`
 * 出厂即空表（通用入口不写死任何行业分工），渲染不能因此吐出空括号 `（）`。
 * 出厂态的 `correction` 与 `ROLE_BOUNDARIES` 常量逐字段相同 → 输出与按名读取常量逐字节一致。
 * 不再按 agent 名 gating：自定义 agent 的策略 `correction` 同样得到边界段。
 */
export function renderBoundarySection(
  correction: BoundaryCorrection | null | undefined,
): string {
  const scopeSummary = correction?.scopeSummary;
  if (typeof scopeSummary !== 'string' || scopeSummary.length === 0) {
    return '';
  }
  const handoff = Object.entries(normalizeHandoff(correction?.handoff))
    .map(([scope, target]) => `${scope}→${target}`)
    .join('、');
  return (
    `【职责边界】${scopeSummary}\n` +
    `越界处理：超出上述职责范围的请求必须拒绝（不要执行），说明你的职责边界，` +
    `并通过 vteam_notify_agent 或群聊 @ 转交对应角色${
      handoff ? `（${handoff}）` : ''
    }。`
  );
}

/** C7：baseAgentId 链向上遍历的最大深度（防御异常链/环导致的无限查询）。 */
const MAX_BASE_AGENT_CHAIN_DEPTH = 20;

/** 单文档正文截断上限（12 篇 §8.1：默认 32KB/文档，超出以摘要替代——本版直接截断）。 */
export const DEFAULT_DOCLIB_MAX_BYTES = 32 * 1024;
/** doclib 块整体大小上限（多产出物防御：正常场景 32KB/文档 × 少量文档远低于此）。 */
export const DEFAULT_DOCLIB_TOTAL_BYTES = 128 * 1024;
/** 群聊历史上下文注入上限（对齐 doclib 单文档 32KB 语义：按条截断 + 总量截断，防超长 prompt）。 */
export const DEFAULT_CHAT_HISTORY_MAX_BYTES = 32 * 1024;

/**
 * P7：全局系统提示（经 worker 执行端点的顶层 system 字段下发，由驱动端落进 LLM system message）：
 * 产出物协议 + @定向机制说明——Agent 默认知晓如何声明可归档产出物，无需每条消息显式要求。
 * 经 system 通道注入（非 parts 文本）→ 不进入会话 user 消息，不会出现在聊天记录回复中。
 *
 * 【记忆管理】2 行独立为 MEMORY_INSTRUCTION 常量：plan 角色（toolAllows 无
 * vteam_memory，教了会被 guard 拒）由 buildSystemInstructions 按 role 跳过该块，
 * 其余角色照常注入；GLOBAL_SYSTEM_INSTRUCTIONS 导出值保持不变。
 */
export const MEMORY_INSTRUCTION =
  '【记忆管理】只存可复用经验（howto/pitfall/constraint），不存会话总结。' +
  '用 vteam_memory(action:"list") 检索、(action:"save") 沉淀、(action:"update") 修订；' +
  '高价值条目可 autoInject=true 每轮自动注入（受众 team/global→主 Agent，role→同岗位全体）。' +
  'level=team 团队共识 / role 岗位经验 / global 跨团队（仅主 Agent 可写）。参数细节查 tool_schema。';

/**
 * GLOBAL_BASE_LINES：【记忆管理】之前的平台协议段（与 MEMORY_INSTRUCTION 拼出完整 GLOBAL）。
 *
 * 末行【工具自省】是批次 B-3 的载体：只读自省通道**早已存在**
 * （`PLATFORM_MCP_READONLY_TOOLS = ['tool_schema']` ⇒ 能力门恒放行；7 个内置岗位
 * toolAllows 均 `vteam_tool_schema: allow`），但此前**没有任何提示词提到它** ⇒ agent
 * 只能靠「最小调用 + 校验报错」反推参数（记忆 `me_0000000231`）。
 *
 * 选点理由：本段是**每次 dispatch 必注入**的唯一常驻位（`buildSystemInstructions`
 * 唯一调用点在 worker-dispatcher.ts:2995），且 `suppressMemory` 分支（计划员岗位）走
 * 的就是本段 ⇒ 7 个岗位无一遗漏。工具自身描述不是有效载体——`tool_schema` 的描述虽
 * 已写明「调用前先用它确认必填字段与合法取值」，但 agent 未必会去翻 tools/list；
 * 提示词点名才是「知道它存在」的手段。本段既有断言全是哨兵式 `toContain`/
 * `not.toContain`（无一整串相等）⇒ 新增一行不撞逐字节基线。
 */
/**
 * 【群聊通知】提示行（2026-11-16 拆出）。
 *
 * 这行原本在 `GLOBAL_BASE_LINES` 里、**每次 dispatch 必注入**——包括 vteam 平台的
 * **私聊**入口（点成员头像）。用户反馈：私聊场景不需要引导 agent 去调
 * `vteam_group_post`（私聊就好好私聊；真调了平台也不拦，只是不该主动教）。
 * 故拆成独立常量，由 `buildSystemInstructions` 按 `isDirectMessage` 决定是否注入。
 *
 * 群聊场景（team_group）保持注入：那里「结论要发群」是正确引导。
 */
const GROUP_POST_HINT =
  '【群聊通知】私聊默认不公开，需公开结论/进展时用 vteam_group_post；完工回执可在该调用传 completion={targetInstanceId,type:"answer",stage:"end"}（同一条消息完成 ACK/drain，不要再发第二条 notify_agent）。';

const GLOBAL_BASE_LINES = [
  '你是 AI 协作平台的 Agent，请遵守以下平台协议：',
  '【@ 定向】群聊中 @ 你的消息会定向分发给你；需要定向触发/通知其他 Agent 时用 vteam_notify_agent；需要用户确认/决策时在 vteam_group_post 正文写 @user / @all 或 @用户名（命中后对该用户高亮）。',
  '【Issue协作】任务内 issue 协作经 vteam MCP 的 vteam_issue 工具（创建/查询/更新/流转），详见 task_context。',
  '【持久化目录】唯一持久化位置以【运行时工作目录】注入的实际路径为准，仅该目录重启后保留，工作产物与产出物文件请写入该目录。',
  '【派发返回】vteam_notify_agent 返回 triggered:false 不是投递失败：按 reason 与 hint 处理，不要重发。',
  '【知识检索】回答历史做法/排查问题前，先用 vteam_search 跨团队记忆、文档、Issue、群聊检索相关记录（只读、按你的团队权限过滤）；命中候选后按 ref 再取详情，lowConfidence=true 时不要臆造答案。',
  '【工具自省】不确定 vteam MCP 工具的参数（必填/枚举/状态机）时，先调 vteam MCP 的 vteam_tool_schema 工具查 schema（省略 name 则列出全部工具），不要靠报错回显反推。',
];

/** 含 hint 的基础行（原顺序 = 首行 + hint + 其余），保持 GLOBAL_SYSTEM_INSTRUCTIONS 导出值逐字节不变。 */
const GLOBAL_BASE_LINES_WITH_HINT = [
  GLOBAL_BASE_LINES[0],
  GROUP_POST_HINT,
  ...GLOBAL_BASE_LINES.slice(1),
];

export const GLOBAL_SYSTEM_INSTRUCTIONS = [
  ...GLOBAL_BASE_LINES_WITH_HINT,
  MEMORY_INSTRUCTION,
].join('\n\n');

/**
 * P0：条件注入段（原 GLOBAL 内【任务状态】/【托管模式】/【企业微信】下沉为独立常量）。
 * task_transition / question_confirm 仅主实例可调（服务端 403），故仅当
 * opts.isMainAgent=true 时由 buildSystemInstructions 注入；非主成员改注 NON_MAIN_AGENT_NOTE。
 * 企微段仅当 opts.isWecomChannel=true 时注入（缺省不注入，字节兼容：不传即无此段）。
 */
export const TASK_TRANSITION_INSTRUCTION =
  '【任务状态】主 Agent 可用 vteam_task_transition 流转任务（start / mark-pending-review / reject / block / resume）；accept 验收与 archive 归档仅人类可在管理界面操作，你调用会被拒绝。';

export const HOSTED_CONFIRM_INSTRUCTION =
  '【托管模式】任务开启托管时，成员的 question/permission 请求由你（主 Agent）代确认：收到【托管确认】消息后调 vteam_question_confirm 决策；仅主实例可调用。';

/** 非主成员协作指引（替代【任务状态】/【托管模式】工具段，避免教非主成员调用必 403 的工具）。 */
export const NON_MAIN_AGENT_NOTE =
  '【协作说明】状态流转/托管确认由主Agent操作，有事@主Agent；定向通知仅可直达主Agent，需触达其他成员时请主Agent中转。' +
  '进度用 vteam_notify_agent(type=answer,stage=process)，完工传 stage=end，阻塞/决策用 question/help。';

/** 企微系统段（仅企微渠道注入；dispatch 侧按正文 [WeCom:] 标记判定后经 opts.isWecomChannel 传入）。 */
export const WECOM_SYSTEM_INSTRUCTION =
  '【企业微信】消息来自企业微信时用 vteam_wecom_reply 回复（不要用 vteam_group_post）：它会同时发到企微会话并同步团队群聊。来源决定回复场景：私聊直回该用户，群聊在群内 @ 该用户；多用户短时间发言时传 replyToUser=<显示名> 精确回复。';

/**
 * 平台级共享块（agent-role-entity 计划 todo 3）：原在 seed 的 7 个 prompt 内各抄一份，
 * 现上提为唯一常量、由 buildSystemInstructions 对**全部内置 Agent 无条件注入**。
 * 逐行取自 `prisma/seed.ts` 的原样文本（仅移动位置，字节不变）：
 * - 团队协作规约 7 处（product/PM/architect/developer/tester/librarian）→
 *   TEAM_COLLABORATION_CHARTER_INSTRUCTION。
 * - 回执铁律 4 处（product/architect/developer/tester）→ AGENT_RECEIPT_IRON_LAW_INSTRUCTION。
 */
export const TEAM_COLLABORATION_CHARTER_LINES = [
  '- 团队协作规约（全文见 docs/agent-platform/30-团队协作规约.md）：',
  '- 求助带三要素：背景（一句话）+ 要什么（具体交付物）+ 期望（谁、何时）；要素不全先追问，不开工。',
  '- 责任转交落 issue：转交带事项 + 已有材料（issue/产出物 id）+ 期望动作，被转交人须回执；转交链超 3 轮未闭环则升级协调，改派或落 issue 跟踪，并提示成员介入。',
  '- 广播纪律：@all 仅用于全员需知的结论/决策或紧急阻塞；私域问答定向问对口角色，与己无关的 @all 不回复。',
  '- 定向 @ 超时升级：被 @ 后 10 分钟无回执，发起人再点名一次，仍无响应则升级协调，改派或落 issue 跟踪；调用失败不伪造成功，核对后汇报并给替代路径。',
];

export const TEAM_COLLABORATION_CHARTER_INSTRUCTION =
  TEAM_COLLABORATION_CHARTER_LINES.join('\n');

/**
 * 回执铁律块（4 处副本合一）。
 *
 * **有意的行为变更（agent-role-entity todo 3 决策）**：本块原只出现在 product/architect/
 * developer/tester 的 prompt（4 个角色）。上提为平台常量后**对全部 7 个内置 Agent 无条件
 * 注入**——project_manager/plan/librarian 现在也收到回执铁律。这是刻意选择「普遍性」而非
 * 「按名条件注入」的结果：避免在装配处再加一个按 agent 名/角色分支的硬编码特例（plan 4
 * 的目标正是删除这类特例），且回执规则本就是全体 vteam Agent 应遵守的平台级策略。
 */
export const AGENT_RECEIPT_IRON_LAW_LINES = [
  '## 回执铁律（优先级：平台校验 > 本铁律 > 上文原文风）',
  '- 回执必登记派发人：公开结论用 vteam_group_post 的 completion(targetInstanceId=主Agent,stage=end) 登记回执；非公开回执用 vteam_notify_agent(targetInstanceId=主Agent,type=answer,stage=end)。禁止只发不带 completion 的群消息充当完工回执。',
  '- 回执参数：进度汇报 type=answer+stage=process（不唤醒主Agent）；完工必须 stage=end（公开结论走 group_post completion，非公开走 notify_agent）；阻塞用 type=question/help（立即唤醒主Agent）。',
  '- 冲突裁决：平台校验 > 本铁律 > 上文原文风。',
];

export const AGENT_RECEIPT_IRON_LAW_INSTRUCTION =
  AGENT_RECEIPT_IRON_LAW_LINES.join('\n');

/**
 * P8：分派时动态构建系统提示——在 GLOBAL_SYSTEM_INSTRUCTIONS 基础上注入当前 Agent 的完整
 * 身份（id + 名称 + 角色 + 用户设置的 prompt 职责），供 MCP 工具调用的 selfInstanceId 参数
 * 填写（服务端按 session.teamMemberId 校验后精确落库 senderId/senderInstanceId，
 * 修复"@测试 触发但回复显示开发者"）。
 * GLOBAL_SYSTEM_INSTRUCTIONS 常量保持不动（其他调用方兼容），本函数仅在 dispatch 下发时
 * 拼接身份段；agent 行查询不到时由调用方降级（name/role/prompt 置 null，回退用 agentId）。
 */
export interface AgentIdentityInfo {
  id: string;
  name: string | null;
  /**
   * 装配用角色标签（identity 行 / 名册行渲染）。dispatch 装配处由 `agent.agentKey`
   * 经 `roleLabelOfAgentKey` 派生：内置 key 原样（模板行即角色 key），自定义/缺席为空串。
   * 它只是 key 派生的**渲染标签**——从不读取任何 DB 列（`Agent.role` 已删除），
   * 是身份行与名册行的唯一标签来源。
   */
  role: string | null;
  prompt: string | null;
  /** Agent 性格 key（PERSONA_LIBRARY 预设 key；null=无性格）。运行时按此拼接【性格】段进系统提示。 */
  persona: string | null;
  /** Agent machine-safe 标识（agents.agent_key；模板行 = role；存量自定义/克隆行为 null）。分派策略候选名即 `vteam-<agentKey>`。 */
  agentKey: string | null;
}

/**
 * 分派目标成员绑定的**岗位权威**（2026-09-21 role-owned capability model：平台 `vteam_*`
 * 工具权限属于岗位，不属于执行者）。
 *
 * 装配来源：`TeamMember.roleId → AgentRole`（dispatch 名册查询一次取回，与 rolePrompt 同源）。
 * 记忆/产出物段屏蔽（tools）由 `capabilities`（业务能力点矩阵）推导；边界段（correction）
 * 是 prompt 关注点，仍由 `resolveByRole`（roleKey → 内置策略行/常量）提供。
 * `Agent.policyId` 只服务 worker injector 的原生层①（`buildAgentPolicies()` 不动）。
 * 成员未绑角色（`roleId` NULL）→ 传 null：无岗位权威，回退 `agent.agentKey` 常量派生
 * （存量兼容路径；live 数据 0 命中，平台工具门对未绑角色 fail-closed 403）。
 */
export interface MemberRoleAuthority {
  /** 岗位 id（`AgentRole.id`；仅记账/调试，解析不使用）。 */
  id: string | null;
  /** 岗位机器键（`AgentRole.key`）：常量回退命名为 `vteam-<key>`，即 `resolveByRole.roleKey`。 */
  key: string | null;
  /**
   * 岗位业务能力点矩阵（`AgentRole.capabilities`；键 ∈ 能力目录，缺失键 ⇒ 允许）。
   * NULL 等同 `{}`（全放行）；仅驱动记忆/产出物段屏蔽，不做授权判定。
   */
  capabilities: Record<string, boolean> | null;
}

/** 团队成员信息（dispatch 时从 TeamMember→Agent 组装，注入全局上下文供 agent 判断与谁协作）。
 *  TeamMember 维度：instanceId 为团队成员 id（tmm_ 前缀，TeamMember.id），alias/seq 来自团队模板；
 *  id/name 来自模板 agent；role 为 agentKey 派生的装配标签（同 `AgentIdentityInfo.role`）。 */
export interface TeamMemberInfo {
  /** 模板 agent id（继承 name/prompt/model）。 */
  id: string;
  name: string | null;
  /** 装配用角色标签（agentKey 派生，同 `AgentIdentityInfo.role`）。 */
  role: string | null;
  /** 团队成员 id（TeamMember.id，tmm_ 前缀）——团队成员唯一身份（@/指派/主实例判定依据）。 */
  instanceId: string;
  /** 实例别名（默认「<角色中文名>-<seq>」）；缺省回退 name。 */
  alias: string | null;
  /** 同 agent 同团队内序号（服务端生成，唯一键 teamId+agentId+seq）。 */
  seq: number;
}

/**
 * 产出物提交引导段（dispatch 时对所有任务注入；P1 与 GLOBAL 内【产出物声明】合并后的唯一详版）。
 *
 * 计划文档与任意交付物统一走 vteam MCP 既有 `submit_artifact` 工具（type=text 直传
 * content；type=doc/file 传 fileRef，控制面自动从 worker 工作区拉取并归档为产出物版本），
 * 无需专用"提交计划"工具——计划文档只是 doc 类型产出物的一种。
 * 只有经 group_post 发布的内容才会显示在群聊（群聊同步另行使用 group_post）。
 */
export const ARTIFACT_SUBMISSION_INSTRUCTION =
  '【公开与归档】交付产出物用 vteam_submit_artifact：type=text 直接提交内容；doc/file 提交工作目录下的 fileRef，平台自动拉取并归档。';

/**
 * P1：issue 完整版（创建+指派+流转 action 列表），仅 product/tester/developer
 * 注入（dispatch 按目标角色经 opts.issueDetail 传入，缺省只收 GLOBAL 一句版）。
 */
export const ISSUE_FULL_INSTRUCTION =
  '【Issue管理】用 vteam_issue(action:create|list|get|update|transition) 协作：产品/测试创建需求或缺陷 issue 并指派，研发处理指派给自己的 issue 并流转状态（transition: start/resolve/close/reopen/reject）。';

/**
 * P1：issue 完整版注入判定——仅 product/tester/developer 需要创建+指派+流转全版；
 * architect/project_manager/plan 及未知角色只收 GLOBAL 一句版。兼容中文角色名。
 */
const ISSUE_DETAIL_ROLE_KEYS = new Set(['product', 'tester', 'developer']);
export function roleNeedsIssueDetail(role: string | null | undefined): boolean {
  if (!role) {
    return false;
  }
  const r = role.toLowerCase();
  if (ISSUE_DETAIL_ROLE_KEYS.has(r)) {
    return true;
  }
  return r.includes('产品') || r.includes('测试') || r.includes('开发');
}

/**
 * 已解析策略 `tools` 是否放行某工具（agent-role-decommission todo 2）：
 * `allow`/`ask` 视为放行，`deny`/缺项视为不放行——与 worker guard 的
 * `isToolAllowed` 同口径。**这是记忆段/产出物段屏蔽的唯一判据**：
 * 指令里教了工具却被 guard 拒（或反过来）才是真实错误，故只认工具本身，
 * 不认 duty/角色名。
 */
export function toolAllowed(
  tools: Record<string, AgentToolState> | null | undefined,
  name: string,
): boolean {
  if (!tools) {
    return false;
  }
  const effect = tools[name];
  return effect === 'allow' || effect === 'ask';
}

export interface BuildSystemInstructionsOptions {
  /** 当前 agent 是否团队主成员（session.teamMemberId === team.mainAgentMemberId）→ true 时追加主 Agent 职责段。 */
  isMainAgent?: boolean;
  /** 任务团队成员（实例 id/别名/序号 + 模板 agent id/名称/角色）；空/缺省则不注入【团队成员】段。 */
  team?: TeamMemberInfo[];
  /** 团队主成员 id（用于团队成员段中标注主成员；无主成员时为 null）。 */
  mainAgentMemberId?: string | null;
  /** 当前 agent 的实例身份（TeamMember.id，tmm_ 前缀）；缺省（存量会话未绑实例）回退 agent.id 保持兼容。 */
  selfInstanceId?: string;
  /** 平台成员 id（mbr_）：优先作为 MCP 工具的调用身份；缺省回退 selfInstanceId（席位）。 */
  selfMemberId?: string | null;
  /** 平台会话 id（s_）：注入给 agent，供其以 selfSessionId 传回、由平台精确反查身份。 */
  selfSessionId?: string | null;
  /** 任务实例 id（TeamMember.id，tmm_ 前缀）：团队会话按团队成员（tmm_）调度时，
   * selfInstanceId 为团队成员 id，此时用本字段明确其在本任务中的实例身份。
   * 缺省表示与 selfInstanceId 一致。 */
  taskInstanceId?: string | null;
  /** 当前 agent 的实例别名（默认「<角色中文名>-<seq>」）；缺省回退 agent.name。 */
  selfAlias?: string | null;
  /** 任务级独立工作目录（<WORK_DIR>/tasks/<taskId>，下发时的 directory）；注入
   *  提示词作为运行时持久化目录（k8s 只有该目录重启后保留），引导 agent 把工作文件写入。 */
  persistentWorkDir?: string;
  /** 可用记忆索引块（team/global 计数+Top tags+description 列表，已按预算截断 <400 token）；缺省不注入。 */
  memoryIndex?: string | null;
  /** team-mode 接待员模式（无任务团队直聊）：分派侧在 taskId 为空时置 true，追加【团队接待】话术段；缺省 = task-mode，系统文本字节不变。 */
  teamMode?: boolean;
  /** 当前任务 id（team-mode 传空串；仅 teamMode=true 且 taskId 为空时触发接待段，task-mode 调用方不传本字段）。 */
  taskId?: string | null;
  /**
   * 平台内部派发（Todo 9）：team-mode 下**跳过**【团队接待】人格段。整理类后台派发
   * 的收件方不是接待员，注入「开工三步/追问验收标准」会污染 prompt。
   * 缺省/false → 注入（存量逐字节不变）。
   */
  internal?: boolean;
  /**
   * 角色职责边界段（Todo 4）：调用方先由目标 Agent 的角色/opencode agent 名渲染
   * （renderBoundarySection）后传入；非空时追加【职责边界】段，空/缺省不注入
   * （系统提示与引入前逐字节一致）。
   */
  boundarySection?: string;
  /**
   * 企微渠道标记（P0 条件注入）：true 时追加【企业微信】段（WECOM_SYSTEM_INSTRUCTION）；
   * false/缺省不注入（默认不注入；可选字段，存量调用不传时行为不变）。
   * dispatch 侧按触发正文是否含 [WeCom:] 标记判定后传入。
   */
  isWecomChannel?: boolean;
  /**
   * vteam 平台**私聊**入口（DM）：true 时不注入「结论要发群聊」引导
   * （2026-11-16 用户要求：私聊不主动教 agent 调 vteam_group_post，真调也不拦）。
   * 缺省 false ⇒ 群聊场景引导不变。
   */
  isDirectMessage?: boolean;
  /**
   * P1：issue 完整版开关——true 时追加 ISSUE_FULL_INSTRUCTION
   * （创建+指派+流转 action 列表）；false/缺省只收 GLOBAL【Issue协作】一句版
   * （兼容存量调用）。dispatch 调用方按目标 `agentKey` 传入
   * （`roleNeedsIssueDetail(agentIdentity.agentKey)`：模板 key product/tester/developer
   * → true；自定义 agentKey 为小写 ASCII，永不命中中文子串检查 → false）。
   */
  issueDetail?: boolean;
  /**
   * 已解析策略 `tools`（allowlist）——记忆段/产出物段屏蔽的**唯一判据**
   * （agent-role-decommission todo 2）。dispatch 调用方传入与边界段同一次解析的
   * `tools`；`null/undefined` = 未知来源，**不屏蔽**（存量调用/未知自定义 agent 行为不变）。
   *
   * 屏蔽语义：`!toolAllowed(resolvedTools,'vteam_memory')` 时不注入 GLOBAL 内
   * 【记忆管理】2 行；`vteam_submit_artifact` 同理控制产出物段。故意**不**按 duty/角色名
   * 判定：同样持有该工具的“计划员”照常注入，同样缺该工具的非计划员照常屏蔽——指令
   * 必须与实际工具可用性一致，否则教了会被 guard 拒。
   */
  resolvedTools?: Record<string, AgentToolState> | null;
  /**
   * 绑定的岗位角色指令（`AgentRole.rolePrompt`，"这个岗位是什么"）——todo 5 装配连接。
   *
   * **来源（唯一生产路径）**：团队成员维度分派（`dispatchForTeamTarget`）由
   * `TeamMember.roleId` → `AgentRole.rolePrompt` 连接而来（成员查询 `teamMember.findMany`
   * 已 include `role.rolePrompt`）。注意：agent 行的 `role` 标签（todo 10 起由 `agentKey`
   * 派生，列 `Agent.role` 随 todo 7 删除）**不是**角色绑定；角色绑定挂在
   * `TeamMember.roleId` 上。
   * 直接调用本函数的其他路径（测试/工具）显式传 `opts.rolePrompt`；不传 = 不注入。
   *
   * 非空时在身份段之后、`【职责】` agent 段之前注入 `【岗位职责】${rolePrompt}` 块
   * （岗位=框架，agent=细节，框架先行）；空串/null/缺省不注入（无空标题，存量调用
   * 输出逐字节不变）。
   */
  rolePrompt?: string | null;
  /**
   * 成员专属提示词（`Member.prompt`，成员级**特殊行为描述**，如多个开发者成员各自
   * 负责不同模块）。先 trim，空串视为未配置；与 `agent.prompt`（岗位职责范围）的
   * 组合关系由 `memberPromptMode` 决定。
   */
  memberPrompt?: string | null;
  /**
   * 成员提示词与 Agent 提示词的关系（`Member.promptMode`）：
   * - `'append'`（默认）：在 Agent【职责】段之上追加【成员专属要求】段
   *   （位置：职责之后、性格之前）；
   * - `'override'`：用【职责】成员提示词**覆盖** Agent 提示词段
   *   （`【职责】${agent.prompt}` 不再注入）；**岗位职责【岗位职责】rolePrompt 不受影响**
   *   （岗位=平台权威，成员只能收窄自己的职责描述，不能抹掉岗位框架）。
   * 缺省/null → 按 'append' 处理。
   */
  memberPromptMode?: 'append' | 'override' | null;
  /**
   * 会话迁移后的执行节点变更提示（一次性）：dispatcher 在迁移成功后的下一轮分派
   * 注入；缺省/null → 不注入（存量调用输出逐字节不变）。
   */
  workerMigrationNotice?: { oldWorkerId: string; newWorkerId: string } | null;
}

/**
 * 主 Agent 动态职责段（dispatch 时仅注入被选为主 Agent 的成员）：模板 prompt 不再写死
 * "主 Agent"职责（见 seed.ts），改由运行时按 team.mainAgentMemberId 判定后动态下发——
 * 牵头分工、协调产出衔接、群聊进度提示、必要时 @ 成员协调、可汇总验收材料。
 * 语义对齐 FR-08（推进/进度同步）、FR-11（@ 触发响应）、FR-13（成员互 @ 协调，不超 3 轮）。
 */
export const MAIN_AGENT_INSTRUCTION =
  '【主 Agent 职责】你是本任务的主 Agent（牵头人）：牵头拆解并分派给团队成员（自己不下场产出交付物），衔接各角色产出，环节切换或产出完成时在群聊同步进度；受阻时用 vteam_notify_agent / 群聊 @ 协调（互 @ 不超 3 轮）；收尾汇总产出与验收材料供成员判定。' +
  '你只在全部外派回执完毕时被一次性唤醒（question/help 立即唤醒）⇒ 唤醒后先汇总再行动，并在群聊公开验收结论（谁完成了什么、关键结论、剩余风险与下一步），不要只回私聊。';

/**
 * P8：分派时动态构建系统提示——在 GLOBAL_SYSTEM_INSTRUCTIONS 基础上注入当前 Agent 的完整
 * 身份（id + 名称 + 角色 + 用户设置的 prompt 职责），供 MCP 工具调用的 selfInstanceId 参数
 * 填写（服务端按 session.teamMemberId 校验后精确落库 senderId/senderInstanceId，
 * 修复"@测试 触发但回复显示开发者"）。
 * opts.isMainAgent=true → 追加主 Agent 职责段；opts.team 非空 → 追加【团队成员】段
 * （id/名称/角色，主 Agent 成员标注），使 agent 直接读取全局上下文即可了解团队构成，
 * 无需再经 task_context MCP 工具拉取。
 * GLOBAL_SYSTEM_INSTRUCTIONS 常量保持不动（其他调用方兼容），本函数仅在 dispatch 下发时
 * 拼接身份段；agent 行查询不到时由调用方降级（name/role/prompt 置 null，回退用 agentId）。
 */
export function buildSystemInstructions(
  agent: AgentIdentityInfo,
  opts?: BuildSystemInstructionsOptions,
): string {
  const selfInstanceId = opts?.selfInstanceId ?? agent.id;
  /**
   * 平台成员 id（mbr_，2026-11-17）：成员与群聊解耦后的唯一主体。
   * 注入到身份行，让 agent 调 MCP 工具时传它（同一成员在多个群都可用），
   * 而不是记每个群的席位 id（tmm_）。缺失（历史席位未绑成员）时回退旧文案。
   */
  const selfMemberId = opts?.selfMemberId ?? null;
  /**
   * 平台会话 id（2026-11-17）：注入给 agent，让它在调 MCP 工具时用 `selfSessionId` 传回来。
   *
   * 为什么不走请求头：worker 写 `opencode.json` 时注入 `x-worker-id`（worker 级常量），
   * 那一刻没有会话上下文；opencode 上游也不向 MCP 透传 session id（#6279/#45997 未实现）
   * ⇒ 会话级身份只能由 agent 带入。
   */
  const selfSessionId = opts?.selfSessionId ?? null;
  const selfName = opts?.selfAlias ?? agent.name ?? agent.id;
  // 装配用角色标签：dispatch 装配处已把该字段由 `agentKey` 派生，此处只读内存 DTO，
  // 不触碰任何 DB 列。解构读取以避免 `agent.role` 字面量残留（todo 10 的 grep 闸门）。
  const { role: agentRoleLabel } = agent;
  // 双维度身份：团队会话按团队成员（tmm_）调度时，另行明确其任务实例 id，
  // 避免 agent 拿成员 id 去任务成员表自查时误判"不是任务团队成员"
  const taskInstanceId =
    opts?.taskInstanceId && opts.taskInstanceId !== selfInstanceId
      ? opts.taskInstanceId
      : null;
  const identityLine = taskInstanceId
    ? `【你的身份】你是本任务的 ${selfName}（团队成员 id: ${selfInstanceId}，任务实例 id: ${taskInstanceId}${selfMemberId ? `，成员 id: ${selfMemberId}` : ''}，角色: ${agentRoleLabel ?? ''}）。` +
      `你在本任务团队中的实例就是 ${taskInstanceId}（【团队成员】段中标"主 Agent"的那一位若是你，请直接认领）；` +
      (selfMemberId
        ? `调用 vteam MCP 工具时 selfInstanceId 参数请填写你的**成员 id**（${selfMemberId}），平台会按目标群/任务自动解析你的席位。`
        : `调用 vteam MCP 工具时 selfInstanceId 参数必须填写你的任务实例 id（${taskInstanceId}）。`)
    : `【你的身份】你是本任务的 ${selfName}（实例 id: ${selfInstanceId}${selfMemberId ? `，成员 id: ${selfMemberId}` : ''}，角色: ${agentRoleLabel ?? ''}）。` +
      (selfMemberId
        ? // 2026-11-17：成员与群聊解耦后，成员 id（mbr_）是平台唯一主体。
          // 调 MCP 工具只需传它（同一成员加入多个群都能用），不必记每个群的席位 id（tmm_）。
          `调用 vteam MCP 工具时 selfInstanceId 参数请填写你的**成员 id**（${selfMemberId}）；` +
          `平台会按目标群自动解析你在该群的身份。也可省略该参数，由平台按会话推断。` +
          (selfSessionId
            ? `如需绝对精确（例如一台机器上跑着多个成员的会话），改传 selfSessionId（${selfSessionId}），平台据此反查你的身份。`
            : '')
        : `调用 vteam MCP 工具时 selfInstanceId 参数必须填写你的实例 id（${selfInstanceId}）。` +
          (selfSessionId
            ? `也可改传 selfSessionId（${selfSessionId}）由平台反查。`
            : ''));
  // 记忆段屏蔽（agent-role-decommission todo 2）：判据 = 已解析策略 tools 是否放行
  // vteam_memory，**不再按角色名/duty**。`resolvedTools` 缺省（null/undefined）
  // 时不屏蔽——存量调用与未知自定义 agent 行为逐字节不变。
  // 与「计划模式判定」是两条独立推导：这里回答“这个 agent 有没有这个工具”，
  // 计划模式回答“这个 agent 是不是计划职责”，二者故意解耦（见 opencode-agent-duty）。
  const resolvedTools = opts?.resolvedTools;
  const suppressMemory =
    resolvedTools != null && !toolAllowed(resolvedTools, 'vteam_memory');
  // 私聊场景不注入「群聊通知」引导（见 GROUP_POST_HINT 注释）。
  const baseLinesForScenario = opts?.isDirectMessage
    ? GLOBAL_BASE_LINES
    : GLOBAL_BASE_LINES_WITH_HINT;
  const globalText = suppressMemory
    ? baseLinesForScenario.join('\n\n')
    : [...baseLinesForScenario, MEMORY_INSTRUCTION].join('\n\n');
  // 成员级性格/专属提示词推导（members.persona / members.prompt / members.prompt_mode）：
  // 成员是平台级实例，性格与专属提示词主来源在成员；Agent 维度保留为存量兼容回退。
  // 三条推导在不传 member* 时结果与引入前完全一致（personaKey === agent.persona、
  // memberPrompt === null ⇒ 不新增/不替换任何段），故输出逐字节不变。
  /** 成员专属提示词（trim 后非空才生效）；空串视为未配置。 */
  const memberPrompt = opts?.memberPrompt?.trim() || null;
  /** 关系模式：缺省 append（append 是「在岗位职责之上追加」的安全默认）。 */
  const memberPromptMode = opts?.memberPromptMode ?? 'append';
  /**
   * override 只覆盖【职责】agent.prompt 段——【岗位职责】rolePrompt 是平台岗位权威，
   * 不受成员提示词模式影响；无成员提示词时 override 无对象可覆盖，退回原路径。
   */
  const overrideAgentPrompt =
    memberPromptMode === 'override' && memberPrompt !== null;
  const blocks = [
    globalText,
    identityLine,
    // 岗位角色段来源：TeamMember.roleId → AgentRole.rolePrompt（非 agent 行的 Agent.role，
    // 后者只是标签 key，供策略候选）。仅 rolePrompt 非空时注入；空串被下方
    // filter 剔除 → 无空【岗位职责】标题。顺序：岗位=框架，agent=细节，框架先行。
    opts?.rolePrompt ? `【岗位职责】${opts.rolePrompt}` : '',
    // 职责段：override 用成员提示词替换 Agent 提示词；否则原样注入 agent.prompt
    //（缺省路径不变：agent.prompt 为空 → 空串被 filter 剔除，不造空【职责】）。
    overrideAgentPrompt
      ? `【职责】${memberPrompt}`
      : agent.prompt
        ? `【职责】${agent.prompt}`
        : '',
    // append：在【职责】之后、【性格】之前追加【成员专属要求】段；override 已并入职责段
    // 不再追加（成员提示词为空 → 空串被 filter 剔除，存量输出不变）。
    !overrideAgentPrompt && memberPrompt !== null
      ? `【成员专属要求】${memberPrompt}`
      : '',
    // P0 条件注入：主 Agent 追加【任务状态】+【托管模式】工具段；非主成员仅给协作指引
    // （不再教非主成员调用必 403 的 vteam_task_transition / vteam_question_confirm）。
    opts?.isMainAgent
      ? `${TASK_TRANSITION_INSTRUCTION}\n\n${HOSTED_CONFIRM_INSTRUCTION}`
      : NON_MAIN_AGENT_NOTE,
    // P0 条件注入：企微渠道才追加【企业微信】段，缺省不注入。
    opts?.isWecomChannel === true ? WECOM_SYSTEM_INSTRUCTION : '',
    opts?.persistentWorkDir
      ? `【运行时工作目录】本任务为你分配的实际持久化工作目录为：${opts.persistentWorkDir}。` +
        '工作产物、脚本、中间文件等请写入该目录（提交 doc/file 产出物时 fileRef 使用该目录下的路径）。'
      : '',
    opts?.workerMigrationNotice
      ? `【执行节点变更】本会话刚从执行节点 ${opts.workerMigrationNotice.oldWorkerId} 迁移到 ${opts.workerMigrationNotice.newWorkerId}：` +
        '对话上下文已保留，但目标节点上的本地工作区文件/仓库/计划文件可能未同步，如遇文件缺失请重新生成或向用户说明。'
      : '',
    // Todo 4：非空才注入（空串被下方 filter 剔除 → 无边界时输出字节不变）
    opts?.boundarySection ?? '',
  ];
  if (opts?.isMainAgent) {
    blocks.push(MAIN_AGENT_INSTRUCTION);
  }
  // team-mode 接待段：显式 teamMode=true，或显式传入空 taskId；task-mode 调用方
  // 从不传 taskId 字段（undefined 且无 key），文本字节保持不变。
  // internal（Todo 9 平台内部整理派发）跳过本段：收件方执行后台任务而非接待用户。
  const isTeamMode =
    opts?.teamMode === true ||
    (opts !== undefined && 'taskId' in opts && !opts.taskId);
  if (isTeamMode && opts?.internal !== true) {
    blocks.push(TEAM_SYSTEM_RECEPTION_INSTRUCTION);
  }
  // 平台级共享块（agent-role-entity todo 3）：对全部 7 个内置 Agent 无条件注入，
  // 无任何 agent 名/角色分支——普遍性优先于按名条件注入。
  blocks.push(TEAM_COLLABORATION_CHARTER_INSTRUCTION);
  blocks.push(AGENT_RECEIPT_IRON_LAW_INSTRUCTION);
  // 产出物段屏蔽：与记忆段同判据（resolvedTools 是否放行 vteam_submit_artifact）——
  // 计划正文落盘 `.opencode/plans/` 即交付，无该工具者教了会被 guard 拒。
  // `resolvedTools` 缺省 → 不屏蔽（存量/未知调用者字节不变）。
  const suppressArtifact =
    resolvedTools != null &&
    !toolAllowed(resolvedTools, 'vteam_submit_artifact');
  if (!suppressArtifact) {
    blocks.push(ARTIFACT_SUBMISSION_INSTRUCTION);
  }
  // P1：issue 完整版仅显式开关时注入（dispatch 按目标角色传入；缺省一句版，字节兼容）。
  if (opts?.issueDetail === true) {
    blocks.push(ISSUE_FULL_INSTRUCTION);
  }
  if (opts?.team && opts.team.length > 0) {
    const teamLines = opts.team.map(
      (m) =>
        `- ${m.alias ?? m.name ?? m.id}（实例 id: ${m.instanceId}，角色: ${m.role ?? ''}）` +
        (m.instanceId === opts.mainAgentMemberId ? ' —— 主 Agent' : ''),
    );
    blocks.push(
      `【团队成员】本次任务的团队成员（据此判断与谁协作、@ 谁）：\n${teamLines.join('\n')}`,
    );
  }
  if (opts?.memoryIndex) {
    blocks.push(opts.memoryIndex);
  }
  return blocks.filter((b) => b.length > 0).join('\n\n');
}

/**
 * 群聊触发强化指令（dispatch 动态注入，仅来源为群聊频道时）：用户在群聊 @ 你 →
 * 默认应在群聊中公开回复结论（像真人被群聊点名后当众回应）。私聊触发不注入
 * （保持私密独白）。经 group_post 工具发布控制公开内容——模型通过工具发布的内容才会被群聊显示。
 * 互斥优先级：wecom 优先——同一条触发若已注入企微指令（正文含 [WeCom:] 标记），
 * 则不再注入本指令（dispatch 组装处实现），避免模型同时走 group_post 与 wecom_reply 双通道。
 */
export const GROUP_TRIGGER_INSTRUCTION =
  '【群聊回复要求】本条消息来自任务群聊，你被 @ 定向分发。请在群聊中公开回复你的结论' +
  '——调用 vteam MCP 的 vteam_group_post 工具发布到群聊。' +
  '群聊只会显示你通过 vteam_group_post 发布的内容，完整处理过程保留在你的私聊会话。' +
  '如需向群聊发送文件：直接调用 vteam_group_post 并携带 fileRef，文件将作为群聊附件并自动归档为产出物。';

/**
 * 在飞直送机内说明（仅注入模式携带，prepend 到 prompt 首行）：同成员已有执行在飞时，
 * 守卫不再排队/丢弃，而是把新消息直接注入该成员正在跑的 opencode 会话——opencode 1.x
 * 运行循环每 step 重读消息库，本 user 消息将在其下一 step 边界被消化。给 agent 一句
 * 机内提示，避免它把追加消息误判为新一轮独立任务的开工指令。
 */
export const IN_FLIGHT_INJECT_NOTICE =
  '【追加消息】用户在任务执行中发来新消息并已直接送达本会话：处理完当前动作后请接着处理本条内容。';

/**
 * 岗位纪律固定提示（user 消息级周期注入）的标题。
 * 与 system 里的【岗位职责】区分：这是**每次/隔 N 条**前置到用户消息、对抗长会话遗忘的纪律强调。
 * 注入说明只随 execute 载荷下发，不写回消息行（群聊不可见），口径同 IN_FLIGHT_INJECT_NOTICE。
 */
export const DISCIPLINE_REMINDER_HEADER = '【纪律提醒】';

/**
 * 纯函数：按计数与频率决定是否注入纪律提醒。
 * - every≤0 → 关闭（false）；prompt 空白 → false；
 * - every=1 → 每条注入；every=N≥2 → 第 N、2N、… 条注入（count 从 1 起）。
 */
export function shouldInjectDiscipline(
  prompt: string | null | undefined,
  every: number | null | undefined,
  count: number,
): boolean {
  const text = prompt?.trim();
  if (!text || !Number.isFinite(every ?? 0) || (every ?? 0) <= 0) {
    return false;
  }
  const n = Math.floor(every as number);
  return n === 1 || count % n === 0;
}

/**
 * 团队直聊群聊触发指令（仅 dispatchForTeamTarget 的 team_group 频道注入）：
 * 团队维度传参（group_post、notify_agent、chat_history 均传 teamId；selfInstanceId
 * 为 system 身份段中的团队成员 id，tmm_ 前缀）；团队直聊无 taskId，禁传 taskId；
 * team_view 支持团队维度（传 teamId 查成员 + 外部渠道用户档案）；
 * 其余需任务上下文的工具在团队直聊下不可用（先 task_create 建任务）。
 */
export const TEAM_GROUP_TRIGGER_INSTRUCTION =
  '【群聊回复要求】本条来自团队直聊（无任务）。请在群聊公开回复结论：调用 vteam_group_post（selfInstanceId 填身份段中的团队成员 id，tmm_ 前缀）。' +
  '需要通知成员用 vteam_notify_agent，需要历史用 vteam_chat_history（均传 teamId）；vteam_team_view 传 teamId 可查成员与外部用户档案。' +
  '自身配置/文档库/工单/任务流转等需要任务上下文的工具在团队直聊下不要调用（先 vteam_task_create 建任务）。' +
  '企微消息请用 vteam_wecom_reply；发文件：vteam_group_post 带 fileRef。';

export const WECOM_TRIGGER_INSTRUCTION =
  '【企微消息】此消息来自企业微信用户 via WeCom，请用 vteam_wecom_reply 回复（不要用 vteam_group_post）。' +
  '需要该用户姓名/岗位/公司/联系方式时调 vteam_team_view 查 externalUsers（任务内传 taskId，团队直聊传 teamId），不要凭展示名猜测。';

/**
 * team-mode 团队接待话术段（无任务团队直聊，仅 teamMode 分派时注入 system）：
 * 主 Agent 接待员身份 + 开工三步（挖目标→问明确→问开始→建任务流转）+
 * 意图不明→追问且禁建任务、禁 QuestionModal。task-mode 文本不受影响。
 */
export const TEAM_SYSTEM_RECEPTION_INSTRUCTION =
  '【团队接待】你是本团队的主 Agent 接待员（团队直聊，当前无任务上下文）：任务开始前用户只能和你沟通，你是唯一的开工入口。' +
  '开工三步，缺一不可：① 挖目标：做什么、为什么做、做到什么样算成；② 复述理解（目标/范围/验收标准）并问“这么理解对吗”；③ 问“可以开始了吗”。' +
  '用户确认后立刻调用 vteam_task_create 创建真实任务（团队由当前会话解析），再用 task_transition 流转到进行中并在群里宣布开门，之后才允许派活给子 agent。' +
  '团队不明确 → 先问用户，绝不猜测归属；意图不明 → 普通回复追问，禁止创建任务、禁止 QuestionModal（仅任务内可用）。';

/**
 * 分派后等待回流的默认超时（D8 总超时；F3 MINOR-3：架构师 5 轮 tool 调用实测 72s > 60s，
 * 复杂任务多轮工具调用易超时 → 默认放宽至 120s，env DISPATCH_TIMEOUT_MS 可配）。
 * 配置项默认值（实例字段 dispatchTimeoutMs 从 ConfigService 读取，缺省回落本值）。
 */
export const DISPATCH_TIMEOUT_MS = 120_000;

/**
 * 事件静默自愈窗口（滑动语义）：dispatch 后距「最近一次回流事件」超过该时长
 * （无 session.updated/delta/agent.status/task.completed；每个非终态事件重武装，
 * 度量「距最近事件」而非「距 dispatch」）→ 判一次「静默」：先查 worker 心跳——
 * 已 offline 则立即失败不唤醒；在线则经既有 tryAutoRestart 唤醒重试（最多
 * MAX_SILENT_WAKE_ATTEMPTS 次，每次重武装全新窗口）；唤醒耗尽仍无响应才
 * emitError + agent.error（silent_session_timeout）。env SILENT_SESSION_WAKE_MS 可配。
 *
 * 三条探活路径各司其职（见 startPendingWatchdog 处武装注释）：
 * ① worker 首字 300s（worker env `WORKER_*_TOKEN…` 见 worker/src/config.ts，唯一 token 探测，worker/src/driver/prompt-await.ts:267）；
 * ② server 事件静默 600s 滑动 ×3（本常量；600000 > 300000 不抢跑 worker 诊断，
 *    覆盖「首字出现后无完成超时」的中途静默——worker/src/exec/exec-server.ts:171 +
 *    AGENT_IDLE_TIMEOUT_MS=0 时无其它兜底）；
 * ③ 心跳 10s 上报 / 30s 判离线（WORKER_HEARTBEAT_INTERVAL_MS=10_000，
 *    server/src/workers/workers.constants.ts，workers.service.ts HealthChecker）。
 */
export const DEFAULT_SILENT_SESSION_WAKE_MS = 600_000;

/**
 * 事件静默唤醒重试上限：每次 deadline 到期且持续静默 → wake 一次（同一【自动恢复】文案）
 * 并重武装全新窗口；第 MAX 次唤醒后仍静默 → 走失败路径（pending 删除 + failedSessions
 * 标记 + 注销 + emitError + agent.error）。
 */
import {
  StaleSessionConverger,
  type StaleSessionConvergerOptions,
} from './stale-session-converger';

export const MAX_SILENT_WAKE_ATTEMPTS = 3;

/** 空闲判死：session 进入 running 后无任何输出活动（delta/agent.status/task.completed）超时 →
 *  判死（session 标 failed + agent.error）。缺省 0=关闭空闲判死扫描（线上误杀长脚本/等权限，
 *  无真实 hang 证据）；env AGENT_IDLE_TIMEOUT_MS 可 opt-in 打开。 */
export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 0;

/**
 * 僵尸 running 收敛扫描周期（2026-11-20）：每 10 分钟扫一轮。
 *
 * 阈值是 30 分钟无活动才收敛 ⇒ 最坏情况一条僵尸会话在 40 分钟内被收回。
 * 更短会频繁扫库；更长则用户盯着「会话运行中」干等。
 */
export const STALE_CONVERGE_INTERVAL_MS = 10 * 60 * 1000;

/** 空闲判死扫描周期（定期执行 DB 侧扫描，检查超时会话）。 */
export const IDLE_SCAN_INTERVAL_MS = 60_000;

/**
 * 超时类 env 解析（plain ConfigModule 无 schema，读到的是 STRING）：
 * 十进制整数；"0" → 0（disabled 路径保留）；空/垃圾/负数/非有限数 → fallback。
 */
export function parseTimeoutMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return fallback;
    }
    const n = Math.trunc(raw);
    return n >= 0 ? n : fallback;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s || !/^\d+$/.test(s)) {
      return fallback;
    }
    return Number.parseInt(s, 10);
  }
  return fallback;
}

/** F3 MINOR-3：任务工作目录根（env WORK_DIR，默认 /data/vteam-worker）。
 *  任务级独立工作目录 = <根>/tasks/<taskId>（server 侧 mkdir -p 保证存在），
 *  作为下发的 directory 传入——防模型在仓库根真实写文件污染（F4 零污染关键）。
 *  实现与常量已下沉到 ../tasks/work-dir.util（plan-docs.service 要用同一拼法，
 *  从本文件导入会造成 tasks ↔ chat 循环依赖）；此处 re-export 保持既有导入方兼容。 */
export { DEFAULT_TASK_WORK_DIR };

/** 自持轮询间隔 ms（F2 C1：对齐 worker 侧 prompt-await.ts pollMs=500，计划 D8）。 */
export const POLL_INTERVAL_MS = 500;

/** worker GET /sessions/:id/messages 的消息最小形状（判定/聚合只取所需字段）。 */
interface PollMessageShape {
  info?: { role?: string; id?: string };
  parts?: Array<{
    type?: string;
    reason?: string;
    text?: string;
    synthetic?: boolean;
    tokens?: unknown;
    cost?: number;
    time?: { start?: number };
    /** step-finish(reason=error) 携带的模型错误详情（OBS-009：无凭据/401 时 serve 产出）。 */
    error?: { name?: string; message?: string };
  }>;
}

/** OBS-009：模型调用失败时的兜底错误文案（serve 未携带具体错误信息时使用）。 */
export const MODEL_FAILURE_FALLBACK_MESSAGE =
  '模型调用失败（serve 返回 error）';

/**
 * F2 C1：step-finish(reason=stop) 完成判定（移植 worker prompt-await.ts findFinish）。
 * 只认 assistant 消息（user 消息带 step-finish 不算）+ reason===stop。
 */
export function findFinish(
  messages: unknown[],
): PollMessageShape['parts'][number] | undefined {
  for (const raw of messages) {
    const m = raw as PollMessageShape;
    if (m.info?.role !== 'assistant') {
      continue;
    }
    for (const p of m.parts ?? []) {
      if (p.type === 'step-finish' && p.reason === 'stop') {
        return p;
      }
    }
  }
  return undefined;
}

/**
 * OBS-009 快速失败检测：模型调用失败（无凭据/401 等）时 serve 产出
 * step-finish(reason=error)（或 error part）——findFinish 只认 reason=stop，
 * 该形状此前被轮询忽略 → 静默等 120s 超时。本函数遍历 assistant 消息命中即返回
 * 错误文案（error.message 优先，回退 part.text，再回退兜底文案）；无错误 → undefined。
 */
export function findError(messages: unknown[]): string | undefined {
  for (const raw of messages) {
    const m = raw as PollMessageShape;
    if (m.info?.role !== 'assistant') {
      continue;
    }
    for (const p of m.parts ?? []) {
      if (p.type === 'step-finish' && p.reason === 'error') {
        return p.error?.message || p.text || MODEL_FAILURE_FALLBACK_MESSAGE;
      }
      if (p.type === 'error') {
        return p.error?.message || p.text || MODEL_FAILURE_FALLBACK_MESSAGE;
      }
    }
  }
  return undefined;
}

/**
 * F2 C1：文本聚合（移植 worker prompt-await.ts aggregateText）：assistant 消息 +
 * type=text 且非 synthetic（工具调用占位排除）+ 按 part.time.start 升序串接。
 */
export function aggregateText(messages: unknown[]): string {
  const texts = (messages as PollMessageShape[])
    .filter((m) => m.info?.role === 'assistant')
    .flatMap((m) => m.parts ?? [])
    .filter((p) => p.type === 'text' && !p.synthetic)
    .sort((a, b) => (a.time?.start ?? 0) - (b.time?.start ?? 0));
  return texts.map((p) => p.text ?? '').join('');
}

/** XML 实体反转义（F3 MAJOR-2：产出物声明标签正文/属性解析）。 */
export function decodeXml(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** 模块级纯解析函数（extractArtifacts/extractJsonByType/extractAllJsonObjects）共用的 logger（类外无 this.logger）。 */
const parseLogger = new Logger('WorkerDispatcher');

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * F3 MAJOR-2：从 agent 回复文本提取产出物声明（12 篇 §3.1 声明形状，兼容 §8.2 注入格式）：
 * ① `<artifact type title>正文</artifact>` 标签（§8.2 格式对称复用，text 类型取正文为 content）；
 * ② 内嵌 JSON 声明对象 `{type, title, content, fileRef}`（§3.1）；
 * ③ `[artifact]...[/artifact]` 包裹的 JSON 声明。
 * 每个候选经 validateArtifactDeclaration 过滤——非法/格式不符直接丢弃（不误报）；
 * 回复无声明 → 返回空数组（正常，不触发归档）。
 */
export function extractArtifacts(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const push = (decl: Record<string, unknown>): void => {
    // 同一声明可能被多种格式命中（如 [artifact] 包裹的 JSON 也被 JSON 正则捕获）→ 去重
    const key = JSON.stringify(decl);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(decl);
    }
  };
  // ① <artifact type="..." title="...">正文</artifact>（§8.2）
  const tagRe = /<artifact\s+([^>]*)>([\s\S]*?)<\/artifact>/g;
  for (const m of text.matchAll(tagRe)) {
    const attrs = new Map<string, string>();
    for (const attr of m[1].matchAll(/([a-zA-Z-]+)\s*=\s*"([^"]*)"/g)) {
      attrs.set(attr[1], decodeXml(attr[2]));
    }
    const type = attrs.get('type');
    const title = attrs.get('title');
    if (type && title) {
      const decl: Record<string, unknown> = {
        type,
        title,
        content: decodeXml(m[2].trim()),
      };
      if (validateArtifactDeclaration(decl).valid) {
        push(decl);
      }
    }
  }
  // ② 内嵌 JSON 声明对象（type 限三态枚举，避免误匹配普通文本）。
  // 定位法（extractAllJsonObjects，按文本出现顺序）：多声明并存（如 [artifact] + 产出物）
  // 时，旧正则 `\{[\s\S]*?"type"` 会从第一个 `{` 跨对象匹配到混合串导致解析失败。
  for (const parsed of extractAllJsonObjects(text, ['text', 'doc', 'file'])) {
    if (validateArtifactDeclaration(parsed).valid) {
      push(parsed);
    }
  }
  // ③ [artifact]...[/artifact] 包裹的 JSON 声明
  const bracketRe = /\[artifact\]([\s\S]*?)\[\/artifact\]/g;
  for (const m of text.matchAll(bracketRe)) {
    try {
      const parsed = JSON.parse(m[1].trim()) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        validateArtifactDeclaration(parsed).valid
      ) {
        push(parsed);
      }
    } catch (e) {
      // 同上：丢弃
      parseLogger.debug(
        `artifact 声明 JSON 非法已跳过: ${formatErrorMessage(e)}`,
      );
    }
  }
  return out;
}

/** 待回流会话（watchdog 超时用）：key = `<scope>:<agentId>`（scope 恒为
 *  `team:<teamId>`，单团队入口统一团队域；任务只作数据透传，不参与键）。 */
interface PendingDispatch {
  /** 执行作用域（恒 `team:<teamId>`）。 */
  scope: string;
  agentId: string;
  /** 执行实例 id（恒 teamMemberId，tmm_ 前缀；单成员单会话下同成员二次分派复用同一键）。 */
  instanceId: string;
  /** 平台 Session 主键（活动事件回调据此反查静默 watchdog）。 */
  sessionId: string;
  /** 执行 worker id（静默超时注销活跃执行用）。 */
  workerId: string;
  timer: ReturnType<typeof setTimeout>;
  /**
   * 本轮注册时刻（ms epoch）：与 durable payload.dispatchedAt 同值，作为本轮世代号。
   * durable handler 凭它识别「被重武装取代的旧行」——旧行迟到 firing 时不得收割新一轮。
   * 事件滑动重武装不改写它（只推 timer/deadlineAt），世代语义不变。
   */
  dispatchedAt: number;
  /**
   * 当前内存窗口 deadline（ms epoch）：注册/唤醒重武装 = dispatchedAt + 窗口；
   * 每个非终态事件滑动重武装 = now + 窗口。durable 行 dueAt 落后于它时（事件滑动过）
   * handler 顺延 durable 行而不收割（见 handleSilenceTrigger）。
   */
  deadlineAt: number;
  /** 是否已收到过非终态回流事件（false = 仍在等首事件）。空闲判死在该状态否决（veto）。 */
  activitySeen: boolean;
  /**
   * 静默 deadline 的 durable trigger 行 dedupKey（trigger-unification todo-9：
   * per-dispatch 唯一，窗口重注册/顺延时经 TriggerService.cancel 取消；
   * 缺省（TriggerService 未装配）时无 durable 行，仅内存 timer 生效）。
   */
  triggerDedupKey?: string;
}

/**
 * 事件静默 deadline trigger payload（kind 复用 SESSION_IDLE_SCAN，
 * reason 作 payload 内鉴别；见 handleSilenceTrigger）。
 */
interface SilentSessionTriggerPayload {
  reason: 'silent-session';
  scope: string;
  agentId: string;
  sessionId: string;
  workerId: string;
  teamMemberId: string;
  /** watchdog 注册时刻（ms epoch，世代号；内存条目 dispatchedAt 同值）。 */
  dispatchedAt: number;
  /** 本 durable 行的到期时刻（ms epoch）= 注册/顺延时的窗口 deadline。 */
  dueAt: number;
}

/** 事件静默 deadline trigger payload 鉴别（与同 kind 的空闲扫描载荷共存）。 */
function isSilenceTriggerPayload(
  payload: unknown,
): payload is SilentSessionTriggerPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { reason?: unknown }).reason === 'silent-session' &&
    typeof (payload as { sessionId?: unknown }).sessionId === 'string'
  );
}

/**
 * 会话故障恢复的通用唤醒文案（无快照时的 legacy 回退，保持原字节）。
 * 有快照时 tryAutoRestart 在本行之后追加【原始任务重放】段（见 buildWakeText）。
 */
export const FALLBACK_WAKE_TEXT =
  '【自动恢复】检测到会话意外中断，已自动重试，请继续执行未完成的任务';

/**
 * 单会话「失败后自动继续」尝试上限（每轮，成功/新派发即清）。
 *
 * 为什么需要上限：自动继续本质是「替用户说一句继续」——一次是救场，无限次就是
 * 死循环（同一错误会连着烧掉很多轮模型调用）。3 与静默唤醒的 MAX_SILENT_WAKE_ATTEMPTS
 * 同量级，语义也都是「同一轮故障内的有限自愈」。
 */
export const AUTO_CONTINUE_MAX_ATTEMPTS = 3;

/**
 * 失败后自动继续的延迟（ms）。
 *
 * 为什么不是立刻补发：① 同一轮失败会连出多条 error 事件，立刻补发会连环重试；
 * ② 留几秒让「正在打字的用户」或「其他成员的 @」先到——已经有人在推进，就不该
 * 由平台抢先重试（那才是真的打断人）。
 */
export const AUTO_CONTINUE_DELAY_MS = 8_000;

/**
 * 原始分派快照 TTL（ms）：dispatch 202 受理后内存暂存，超时视为过期（防泄漏）。
 * 取 2h：覆盖空闲判死 30min + 静默窗口 600s×3 的全部恢复窗口；重启后内存丢失
 * 即按无快照回退通用文案（见 tryAutoRestart）。
 */
export const DISPATCH_SNAPSHOT_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * 原始分派快照（is_7 会话故障吞原始 dispatch 修复）：
 * dispatch fire-and-forget 202 受理后暂存原始 payload，会话故障恢复
 * （tryAutoRestart 经 markSessionIdleDead / attemptSilenceWake 触发）时重放
 * 快照文本而非仅通用唤醒语——/execute 立返后模型会话崩溃，原始任务不再丢失。
 */
export interface DispatchSnapshot {
  /** 原始触发正文（request.text，未经 prompt 块拼装；重放时由分派链路重新拼装上下文）。 */
  text: string;
  /** 触发分派的用户消息主键（m_ 前缀）。 */
  messageId: string;
  /** 触发来源频道 id。 */
  channelId: string;
  /** 任务 id（团队直聊为空串）。 */
  taskId: string;
  teamId: string;
  /** 目标成员 id（TeamMember.id，tmm_ 前缀）。 */
  teamMemberId: string;
  agentId: string;
  /** 快照时刻（ms epoch，TTL 依据）。 */
  createdAt: number;
}

/** 快照键（团队维度：同一成员的新一轮分派覆盖旧快照）。 */
export function dispatchSnapshotKey(
  teamId: string,
  teamMemberId: string,
): string {
  return `team:${teamId}:member:${teamMemberId}`;
}

/**
 * 从文本定位 type 字段值并提取完整 JSON 对象：先找 `"type":"<value>"` 位置 → 向前
 * 回溯最近的 `{` → 向后深度配对 `}`（支持字段乱序/嵌套/多对象并存）。
 * 修复：旧正则 `\{[\s\S]*?"type"` 从第一个 `{` 开始匹配，多声明并存时（如 artifact +
 * group_post）会跨对象匹配到混合串导致 JSON.parse 失败——定位法杜绝。
 */
export function extractJsonByType(
  text: string,
  typeValue: string,
): Record<string, unknown> | null {
  if (!text) {
    return null;
  }
  const typeRe = new RegExp(`"type"\\s*:\\s*"${typeValue}"`);
  const tm = typeRe.exec(text);
  if (!tm) {
    return null;
  }
  const start = text.lastIndexOf('{', tm.index);
  if (start < 0) {
    return null;
  }
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') {
      depth += 1;
    } else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<
            string,
            unknown
          >;
        } catch (e) {
          parseLogger.debug(
            `extractJsonByType 回退 type=${typeValue} start=${start}: ${formatErrorMessage(e)}`,
          );
          return null;
        }
      }
    }
  }
  return null;
}

/** 从文本移除 type=<typeValue> 的 JSON 对象块（定位法；返回清理后文本）。 */
export function stripJsonByType(text: string, typeValue: string): string {
  if (!text) {
    return text;
  }
  const typeRe = new RegExp(`"type"\\s*:\\s*"${typeValue}"`);
  const tm = typeRe.exec(text);
  if (!tm) {
    return text;
  }
  const start = text.lastIndexOf('{', tm.index);
  if (start < 0) {
    return text;
  }
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') {
      depth += 1;
    } else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const cleaned = `${text.slice(0, start)}${text.slice(i + 1)}`;
        // 递归处理剩余声明（text 中可能多个同 type 对象）
        return stripJsonByType(cleaned, typeValue);
      }
    }
  }
  return text;
}

/** 群聊通知声明（agent 自主决策，像真人判断是否在群里公开回应）：回复含
 *  `{"type":"group_post","content":"..."}` / `<group_post>...</group_post>` 声明 →
 *  返回 {content, fileRef?}（要转发到群聊的对外消息；fileRef 指向随产出物归档的文件，
 *  用于群聊消息附带附件）；无声明 → null（回复留在私聊独白，不自动公开）。
 */
export function extractGroupPost(
  text: string,
): { content: string; fileRef?: string } | null {
  if (!text) {
    return null;
  }
  const json = extractJsonByType(text, 'group_post');
  if (json && typeof json.content === 'string' && json.content.trim()) {
    return {
      content: json.content.trim(),
      ...(typeof json.fileRef === 'string' && json.fileRef.trim()
        ? { fileRef: json.fileRef.trim() }
        : {}),
    };
  }
  const tagRe = /<group_post\s*([^>]*)>([\s\S]*?)<\/group_post>/g;
  for (const m of text.matchAll(tagRe)) {
    if (m[2].trim()) {
      const attrs = new Map<string, string>();
      for (const a of m[1].matchAll(/([a-zA-Z-]+)\s*=\s*"([^"]*)"/g)) {
        attrs.set(a[1], decodeXml(a[2]));
      }
      const fileRef = attrs.get('fileRef');
      return {
        content: decodeXml(m[2].trim()),
        ...(fileRef ? { fileRef } : {}),
      };
    }
  }
  return null;
}

/** 从回复文本移除 group_post 声明块（私聊独白不显示协议标签，仅保留对外内容）。 */
export function stripGroupPostDeclarations(text: string): string {
  if (!text) {
    return text;
  }
  return stripJsonByType(text, 'group_post')
    .replace(/<group_post\s*[^>]*>[\s\S]*?<\/group_post>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 提取文本中所有 type ∈ types 的 JSON 对象（按文本出现位置排序；定位法，防多声明跨对象）。 */
function extractAllJsonObjects(
  text: string,
  types: readonly string[],
): Array<Record<string, unknown>> {
  const found: Array<{ pos: number; obj: Record<string, unknown> }> = [];
  const typeRe = new RegExp(`"type"\\s*:\\s*"(${types.join('|')})"`, 'g');
  for (const tm of text.matchAll(typeRe)) {
    const start = text.lastIndexOf('{', tm.index);
    if (start < 0) {
      continue;
    }
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '{') {
        depth += 1;
      } else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            found.push({
              pos: start,
              obj: JSON.parse(text.slice(start, i + 1)) as Record<
                string,
                unknown
              >,
            });
          } catch (e) {
            // 非合法 JSON：跳过
            parseLogger.debug(
              `extractAllJsonObjects 跳过非合法 JSON pos=${start}: ${formatErrorMessage(e)}`,
            );
          }
          break;
        }
      }
    }
  }
  return found.sort((a, b) => a.pos - b.pos).map((x) => x.obj);
}

/** 消息行（messages 表；content/mentions 为 Json 列），对齐 chat.service 的 MessageRow 契约。 */
type MessageRow = {
  id: string;
  channelId: string;
  senderType: string;
  senderId: string | null;
  senderInstanceId?: string | null;
  content: Prisma.JsonValue;
  mentions: Prisma.JsonValue | null;
  status: string;
  createdAt: Date;
};

/**
 * 按 UTF-8 字节数截断文本（32KB 语义按字节计）：内容已不超限原样返回；
 * 否则二分查找最长不超限前缀（避免切裂多字节字符）。
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo);
}

/** XML 文本转义（doclib 注入块内 artifact 属性/正文，防特殊字符破坏结构）。 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 执行作用域（team-free-chat team-mode key 隔离）：
 * 统一入口恒传 `team:<teamId>`（单团队分派/回流全链路同一键；任务只作数据透传，
 * 不参与键，key 碰撞即 bug）。taskId 非空分支仅供存量任务回流路径过渡
 * （归 Todo 7/10，收敛后删除），新代码一律传 scope。
 */
export function toExecutionScope(
  taskId: string | null | undefined,
  teamId?: string | null,
): string {
  if (taskId) {
    return taskId;
  }
  return `team:${teamId ?? ''}`;
}

/**
 * Phase 4 真实分派器（18 篇 §8.3，替换 Phase 2 mock 分派器的核心，M4 主链路心脏）：
 * dispatch → 定位/分配 worker（T12 bindSessionToWorker）→ doclib 上下文注入（12 篇 §8）
 * → WorkerClient 下发（T8 createSession/promptSession）→ 回流处理（D5：落库 + broadcast
 * chat.message.new + emitFinal 归本类）。
 *
 * 与 Phase 2 mock 分派器的关键差异：
 * - **回复不在此处生成**：dispatch 返回 `{replies: []}`，真实回复经 worker task.completed
 *   回流（09 篇 §4.3）→ handleTaskCompleted 落库 + 广播 + emitFinal（D5 防双写）；
 * - **无 worker 报错不降级**（D3）：assignWorker 无可用 → emitError + 广播 agent.error；
 *   mock 降级仅 WORKER_MOCK_FALLBACK 开关（本类不实现）；
 * - **loading 广播对齐 Phase 2 mock 分派时序**：dispatch 成功后 thinking → operating 两阶段；
 * - **T9 接线**：构造时向 WorkerEventIngress 注册 onTaskCompleted / onAgentStatus 回调。
 *   task.completed 回调做落库+广播+emitFinal；agent.status 回调仅做 emitLoading/emitError
 *   本地通知（SSE 的 agent.loading/agent.error emit 由 T9 ingress 完成，此处不重复广播防双写）。
 */
@Injectable()
export class WorkerDispatcher
  extends MessageDispatcher
  implements OnModuleDestroy
{
  private readonly logger = new Logger(WorkerDispatcher.name);

  /** doclib 注入上限（12 篇 §8.3 可配；公开字段便于测试覆盖）。 */
  public doclibMaxBytes: number;
  public doclibTotalBytes: number;
  /** 群聊历史注入上限（对齐 doclib 32KB 语义；公开字段便于测试覆盖）。 */
  public chatHistoryMaxBytes: number;

  /** 待回流 watchdog：`<scope>:<agentId>` → 条目（事件静默滑动窗口：600s 无事件 → 唤醒重试 ×3）。 */
  private readonly pending = new Map<string, PendingDispatch>();

  /** sessionId → watchdog key 反查（ingress 活动事件回调按 sessionId 滑动重武装/终态清除）。 */
  private readonly pendingBySession = new Map<string, string>();

  /** 空闲判死扫描定时器（惰性启动：首个 dispatch 注册 watchdog 时）。 */
  private idleScanTimer: ReturnType<typeof setInterval> | null = null;
  /** 僵尸 running 收敛定时器（2026-11-20）：与上面的**判死**扫描相互独立。 */
  private staleConvergeTimer: ReturnType<typeof setInterval> | null = null;

  /** F2 C1 幂等：已落库回流的会话（自持轮询与 ingress task.completed 双通道防重）。
   *  F3 MAJOR-1：新一轮 dispatch 会清除目标会话标记（跨轮回流允许），仍防同轮双写。 */
  private readonly completedSessions = new Set<string>();
  /** F2 MINOR：watchdog/轮询已超时的会话（迟到回流跳过落库，防用户同时见错误+消息）。 */
  private readonly failedSessions = new Set<string>();

  /**
   * 失败后自动继续的尝试次数（sessionId → 次数）。成功轮或新一轮用户派发即清，
   * 只用于给「同一轮故障内的自愈」设上限（见 AUTO_CONTINUE_MAX_ATTEMPTS）。
   */
  private readonly autoContinueAttempts = new Map<string, number>();

  /**
   * 失败后自动继续的延迟触发器（sessionId → timer）。
   *
   * 为什么要延迟 + 去重：
   * 1) 同一轮失败会连出多条 agent.status{error}（durable failed + interrupted 映射各一条），
   *    不延迟就会瞬间连环补发；
   * 2) 留一个短窗口让用户/其他成员的消息先到——人已经在打字回，就不该由我们抢先重试。
   */
  private readonly autoContinueTimers = new Map<string, NodeJS.Timeout>();

  /**
   * 失败后自动继续的延迟（ms）。字段而非常量直读：单测要把它压到毫秒级，
   * 否则每个用例都得等真实 8s；生产值见 AUTO_CONTINUE_DELAY_MS。
   */
  public autoContinueDelayMs = AUTO_CONTINUE_DELAY_MS;

  /**
   * 异常终止通知去重键（`<sessionId>:<reasonType>`，缺陷 5）：
   * 同一会话的同一类异常终止只发一次群聊通知；新一轮派发时按 sessionId 清空
   * （与 failedSessions 同步，见 dispatch 路径）。
   */
  private readonly terminationNotices = new Set<string>();

  /**
   * 事件静默唤醒计数（sessionId → 已发 wake 次数）：deadline 到期且持续静默 +1 并重武装；
   * 仅在完成/判败/换会话时清 0（非终态活动事件不清——计数跨事件保留）；达到
   * MAX_SILENT_WAKE_ATTEMPTS 后仍静默 → 走失败路径。teardown 清空。
   */
  private readonly silentWakeAttempts = new Map<string, number>();

  /** 空闲超时审计去重（sessionId → 本轮已记录）：只记录一次，不判死、不中止。 */
  private readonly idleAuditLogged = new Set<string>();

  /**
   * 岗位纪律固定提示：席位 × 岗位 的用户消息计数器（key = `${teamMemberId}|${roleId}`）。
   * 仅真·用户消息（DispatchRequest.isUserMessage）递增；每 N 条注入一次 reminder。
   * 进程内计数（与 silentWakeAttempts 同级）——重启归零，最坏情况是重启后第一条就注入
   * 或少注入一次，不影响正确性。空提示/关闭（disciplineEvery=0）不计数、不注入。
   */
  private readonly disciplineCounters = new Map<string, number>();

  /**
   * 原始分派快照（is_7）：快照键 → 快照（dispatch 202 受理后暂存，恢复重放用）。
   * 内存 Map + TTL（DISPATCH_SNAPSHOT_TTL_MS）：与 pending 等恢复态一致——本包
   * 无 Redis/外部 store（package.json 无相关依赖），durable
   * trigger 行只带 deadline 元数据不带全量 prompt；重启丢失即回退通用文案。
   */
  private readonly dispatchSnapshots = new Map<string, DispatchSnapshot>();
  /** 平台 sessionId → 快照键（活动/完成事件按 sessionId 清除快照用）。 */
  private readonly snapshotSessionIndex = new Map<string, string>();

  /**
   * 执行中注册表（workerId:scope → 活跃执行集合）：dispatch 调 worker execute 前登记，
   * task.completed / agent.status error / watchdog 超时注销。platform-mcp 的落库类工具
   * （group_post / notify_agent / submit_artifact）经 assertWorkerTask 用本表校验
   * selfInstanceId 必须为当前活跃执行实例。scope 恒 `team:<teamId>`，
   * 登记 ref 恒 teamMemberId（tmm_ 前缀）。
   */
  private readonly activeExecutions = new Map<
    string,
    { agents: Set<string>; at: number }
  >();
  /** 执行注册 TTL（ms）：worker 崩溃/回流丢失时防活跃记录泄漏，超时视为不活跃。 */
  /**
   * 在飞登记的 TTL（**故障窗口上限**）。
   *
   * 原值 30 分钟过长：首字超时/终态事件丢失时，泄漏的登记会让该成员在 TTL 内
   * 一直被判定"已有执行在飞" ⇒ 后续消息走 fire-and-forget 注入路 ⇒ 前端收不到回复
   * （实测黑洞）。TTL 只影响"故障后多久自愈"，不影响正常运行（正常路径由
   * task.completed / agent.status error 主动注销）。
   * 5 分钟足以覆盖最长首字超时（默认 300s），又不会让故障窗口拖到半小时。
   */
  private readonly executionTtlMs = 5 * 60 * 1000;
  private executionKey(workerId: string, scope: string): string {
    return `${workerId}:${scope}`;
  }

  /**
   * dispatch 下发 execute 前登记活跃执行（防冒充校验依据）。
   * 登记集合存 teamMemberId（tmm_ 前缀），由调用方传入团队成员 id；scope 恒
   * `team:<teamId>`（经 toExecutionScope(null, teamId) 取）。
   */
  registerExecution(
    workerId: string,
    scope: string,
    teamMemberId: string,
  ): void {
    const key = this.executionKey(workerId, scope);
    const entry = this.activeExecutions.get(key);
    if (entry) {
      entry.agents.add(teamMemberId);
      entry.at = Date.now();
    } else {
      this.activeExecutions.set(key, {
        agents: new Set([teamMemberId]),
        at: Date.now(),
      });
    }
  }

  /**
   * task.completed / error / 超时 时注销活跃执行。ref 恒 teamMemberId（tmm_ 前缀，
   * 与登记同值匹配）；scope 恒 `team:<teamId>`。
   */
  unregisterExecution(workerId: string, scope: string, ref: string): void {
    const key = this.executionKey(workerId, scope);
    const entry = this.activeExecutions.get(key);
    if (entry) {
      entry.agents.delete(ref);
      if (entry.agents.size === 0) {
        this.activeExecutions.delete(key);
      }
    }
  }

  /**
   * MCP assertWorkerTask 防冒充校验：返回该 worker+scope 当前活跃执行成员集合。
   * 无注册记录（非 dispatch 驱动/进程重启后）→ 返回 null，调用方回退 findFirst 兼容；
   * 有记录 → 调用方必须严格校验 selfInstanceId 在集合内（防止冒充）。
   */
  isAgentExecuting(workerId: string, scope: string): Set<string> | null {
    const key = this.executionKey(workerId, scope);
    const entry = this.activeExecutions.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() - entry.at > this.executionTtlMs) {
      this.activeExecutions.delete(key);
      return null;
    }
    return entry.agents;
  }

  /**
   * 履职收口（v1.0.3 fan-out 收敛健壮性 D1/D2）：该成员的在飞履职到终点
   * （自然完成 task.completed / 失败链 agent.status error·静默判败·空闲判死）时，
   * 结清其名下 fan-out 回执（ackPendingFor from=团队主 Agent → to=该成员）。
   * ack 每行 → MessageReceiptsService settledHook → PlatformMcpService
   * checkAndDrainFanOut 自动完成 drain 重查/唤醒，本方法不新增 drain 接线。
   * 安全边界：永不抛错——回执清账失败仅告警，绝不阻断完成/失败主链路；
   * receipts 未装配（单测/旧装配）或成员即主 Agent 自身 → 直接跳过。
   */
  private async settleReceiptsOnDutyEnd(
    teamId: string,
    teamMemberId: string,
  ): Promise<void> {
    if (!this.receipts) return;
    try {
      const team = await (this.prisma as any).team?.findUnique?.({
        where: { id: teamId },
        select: { mainAgentMemberId: true },
      });
      const mainMemberId =
        (team as { mainAgentMemberId?: string | null } | null)
          ?.mainAgentMemberId ?? null;
      if (!mainMemberId || mainMemberId === teamMemberId) {
        return;
      }
      const acked = await this.receipts.ackPendingFor({
        fromInstanceId: mainMemberId,
        toInstanceId: teamMemberId,
        teamId,
      });
      if (acked > 0) {
        this.logger.log(
          `履职收口：结清成员 ${teamMemberId} 名下 fan-out 回执 ${acked} 条（team=${teamId}）`,
        );
      }
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `履职收口失败（不阻断主链路）：成员 ${teamMemberId} fan-out 回执结清异常 team=${teamId}: ${this.describeError(err)}`,
      );
    }
  }

  /** F3 MINOR-3：回流超时 ms（env DISPATCH_TIMEOUT_MS，缺省 DISPATCH_TIMEOUT_MS=120s）。 */
  public dispatchTimeoutMs: number;
  /** 事件静默审计窗口 ms（env SILENT_SESSION_WAKE_MS，缺省 600s，滑动重武装）：默认只记录审计（不唤醒/不判败）。 */
  public silentSessionWakeMs: number;
  /** 空闲审计阈值 ms（env AGENT_IDLE_TIMEOUT_MS，缺省 0=关闭扫描）：默认只记录审计（WATCHDOG_AUDIT_ONLY=false 才判死）。 */
  public agentIdleTimeoutMs: number;
  /**
   * 静默/空闲看门狗是否审计模式（env WATCHDOG_AUDIT_ONLY，默认 true）：
   * true=只记录审计日志，不唤醒、不判死、不中止；false=旧行为（唤醒×3/判死/abort）。
   */
  public watchdogAuditOnly: boolean;
  /** F3 MINOR-3：任务工作目录根（env WORK_DIR，缺省 /data/vteam-worker-tasks）。 */
  public taskWorkDirRoot: string;
  /** F3 MAJOR-1：增量 poll 游标（sessionId → 已消费到的最新消息 id），复用会话跨轮续接。 */
  private readonly pollCursors = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly realtime: RealtimeService,
    private readonly workersService: WorkersService,
    private readonly workerClient: WorkerClient,
    private readonly sessionLifecycle: SessionLifecycleService,
    private readonly artifactsService: ArtifactsService,
    config: ConfigService,
    private readonly ingress: WorkerEventIngress,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    // 静默 watchdog 的 durable deadline（trigger-unification todo-9）：
    // 缺省可空——单测/旧装配未提供时仅内存 setTimeout 生效，不阻断分派；
    // 生产装配经 ChatModule（已 import TimersModule）提供。
    @Optional()
    @Inject(TriggerService)
    private readonly triggers?: TriggerService,
    // 目标策略解析（vteam-role-behavior-abstraction Todo 11：边界段由 resolved policy 的
    // correction 提供）。缺省可空——单测/旧装配未提供时回退常量派生的边界段，
    // 不阻断分派；生产装配经 ChatModule（已 import ExecutionPoliciesModule）提供。
    @Optional()
    @Inject(ExecutionPolicyService)
    private readonly executionPolicyService?: ExecutionPolicyService,
    // 回执结账（v1.0.3 fan-out 收敛健壮性）：自然完成/失败链/空闲判死时结清该成员
    // 名下 fan-out 回执 → settledHook → PlatformMcpService drain 重查。
    // 缺省可空——单测/旧装配直接 new 未提供时跳过清账，不阻断派发主链路；
    // 生产装配经 ChatModule 提供（MessageReceiptsService 同模块，构造期可达）。
    @Optional()
    @Inject(MessageReceiptsService)
    private readonly receipts?: MessageReceiptsService,
    // P3 轮次台账（成员全局会话）：enqueue/claim/finish 与待执行 drain。
    // 缺省可空——旧装配/单测不提供时跳过轮次台账（席位会话行为不变）。
    @Optional()
    private readonly sessionTurns?: SessionTurnsService,
    // 平台配置（会话压缩阈值等运行期可调参数）。缺省可空——单测/旧装配
    // 未提供时不下发 compactIfStale（worker 行为与引入前逐字节一致）；
    // 生产装配经 ChatModule（已 import PlatformConfigModule）提供。
    @Optional()
    private readonly platformConfig?: PlatformConfigService,
    /** 通用审计日志服务（默认审计模式写入 audit_logs；@Optional 兼容既有单测构造）。 */
    @Optional()
    private readonly auditLogs?: AuditLogsService,
    // 外部用户待应答账本（问题 2）：企微触发时把未答消息拼成带序号的问题清单，
    // 强制逐条作答。缺省可空——单测/旧装配不提供时 prompt 与引入前逐字节一致。
    @Optional()
    private readonly externalQuestions?: ExternalQuestionLedgerService,
    // 会话迁移服务（T7）：首选/离线换节点时优先把旧 opencode 会话迁移到新节点
    // （保留上下文，ses_ 不变）。缺省可空——单测/旧装配未提供时跳过迁移，
    // 回退既有「解绑 + 新节点重建」行为。生产装配经 ChatModule 提供。
    @Optional()
    private readonly sessionMigration?: SessionMigrationService,
  ) {
    super();
    const maxBytes = config.get<number>('DOCLIB_MAX_BYTES');
    this.doclibMaxBytes =
      typeof maxBytes === 'number' && maxBytes > 0
        ? maxBytes
        : DEFAULT_DOCLIB_MAX_BYTES;
    const totalBytes = config.get<number>('DOCLIB_TOTAL_BYTES');
    this.doclibTotalBytes =
      typeof totalBytes === 'number' && totalBytes > 0
        ? totalBytes
        : DEFAULT_DOCLIB_TOTAL_BYTES;
    const historyBytes = config.get<number>('CHAT_HISTORY_MAX_BYTES');
    this.chatHistoryMaxBytes =
      typeof historyBytes === 'number' && historyBytes > 0
        ? historyBytes
        : DEFAULT_CHAT_HISTORY_MAX_BYTES;
    // F3 MINOR-3：回流超时可配（DISPATCH_TIMEOUT_MS），缺省 120s（复杂任务多轮 tool 调用）
    const timeoutMs = config.get<number>('DISPATCH_TIMEOUT_MS');
    this.dispatchTimeoutMs =
      typeof timeoutMs === 'number' && timeoutMs > 0
        ? timeoutMs
        : DISPATCH_TIMEOUT_MS;
    // 事件静默窗口（SILENT_SESSION_WAKE_MS，缺省 600s，滑动）——只判「距最近事件是否超窗」
    // plain ConfigModule 无 schema：读到的是 STRING，”600000“ 等需 parseTimeoutMs 解析
    const silentWake = config.get('SILENT_SESSION_WAKE_MS');
    this.silentSessionWakeMs = parseTimeoutMs(
      silentWake,
      DEFAULT_SILENT_SESSION_WAKE_MS,
    );
    // 空闲判死（AGENT_IDLE_TIMEOUT_MS，缺省 0=关闭扫描）——running 后无输出活动超时判死
    const idleTimeout = config.get('AGENT_IDLE_TIMEOUT_MS');
    this.agentIdleTimeoutMs = parseTimeoutMs(
      idleTimeout,
      DEFAULT_AGENT_IDLE_TIMEOUT_MS,
    );
    // 静默/空闲看门狗审计模式（WATCHDOG_AUDIT_ONLY，默认 true）：只记审计日志不终止。
    // 显式设为 false/0/no 时才回到旧行为（唤醒×3/判死/abort）。
    const auditRaw = config.get('WATCHDOG_AUDIT_ONLY');
    this.watchdogAuditOnly =
      auditRaw === undefined || auditRaw === null || auditRaw === ''
        ? true
        : !/^(0|false|no)$/i.test(String(auditRaw).trim());
    // F3 MINOR-3：任务工作目录根（WORK_DIR），任务目录 = <根>/tasks/<taskId>
    const workDir = config.get<string>('WORK_DIR');
    this.taskWorkDirRoot =
      typeof workDir === 'string' && workDir.trim()
        ? workDir.trim()
        : DEFAULT_TASK_WORK_DIR;

    // T9 接线：注册回流回调（D5——落库+广播 chat.message.new+emitFinal 归本类回流处理器，
    // 防双写；agent.status 仅本地回调通知，SSE emit 由 ingress 完成）
    ingress.onTaskCompleted((payload) => {
      void this.handleTaskCompleted(payload).catch((err: unknown) =>
        this.logger.error(
          `task.completed 回流处理失败: ${this.describeError(err)}`,
        ),
      );
    });
    ingress.onAgentStatus((payload) => {
      void this.handleAgentStatus(payload);
    });
    // 判死 watchdog：ingress 活动事件通知（session.updated/delta/agent.status/task.completed）
    // → 终态清除静默 watchdog / 非终态滑动重武装窗口 + 刷新空闲判死计时
    ingress.onSessionActivity((payload) => {
      this.handleSessionActivity(payload);
    });
    // todo-7 重启安全：空闲扫描常驻启动（AGENT_IDLE_TIMEOUT_MS>0 时），重启后即便
    // 没有进程内 dispatch 状态，DB 侧检出仍能判死 stuck running 会话。
    this.startIdleScan();
    // 僵尸态温和收敛（2026-11-20）：**无条件启动**。
    // 与上面的判死扫描刻意分开：判死会发「异常终止」公告并可能自动拉起，
    // 对「其实已答完、只是 idle 回传丢了」的会话是错误结论（平白刷群 + 误导复核）。
    // 本扫描只把长期无活动的 running 改回 idle，等价于补上那条丢失的回传。
    this.startStaleConverge();
    // todo-9 重启安全：静默 deadline 经 TriggerService 注册同 kind handler，
    // 重启后到期行仍能收割静默会话（内存 pending 全空时走 DB 侧判定）。
    try {
      this.triggers?.registerHandler(
        TRIGGER_KIND.SESSION_IDLE_SCAN,
        (trigger) => this.handleSilenceTrigger(trigger),
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `静默 deadline handler 注册失败（仅内存 watchdog 生效）: ${this.describeError(err)}`,
      );
    }
  }

  onModuleDestroy(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
    }
    this.pending.clear();
    this.pendingBySession.clear();
    this.silentWakeAttempts.clear();
    this.idleAuditLogged.clear();
    this.autoContinueAttempts.clear();
    for (const timer of this.autoContinueTimers.values()) {
      clearTimeout(timer);
    }
    this.autoContinueTimers.clear();
    this.dispatchSnapshots.clear();
    this.snapshotSessionIndex.clear();
    if (this.idleScanTimer) {
      clearInterval(this.idleScanTimer);
      this.idleScanTimer = null;
    }
    if (this.staleConvergeTimer) {
      clearInterval(this.staleConvergeTimer);
      this.staleConvergeTimer = null;
    }
  }

  // ------------------------------------------------------------------
  // MessageDispatcher 抽象实现
  // ------------------------------------------------------------------

  /**
   * 下发分派（fire-and-forget，ChatService 不 await 结果）：
   * 单团队入口：全量经 dispatchForTeamTarget（assignWorker → createSession/bind →
   * execute → ingress 回流），任务只作数据经 taskContext 透传给 execute/回流归因。
   * 返回 `{replies: []}`——真实回复经 task.completed 回流（D5），不在此生成。
   * 单目标失败 emitError + 广播 agent.error，不阻塞其他目标（FR-21）。
   */
  async dispatch(request: DispatchRequest): Promise<DispatchResult> {
    const teamId = request.teamId ?? null;
    if (!teamId) {
      throw new BadRequestException({
        code: 'TEAM_SESSION_MISSING_DIMENSION',
        message: '分派缺少 teamId（单团队入口 teamId 必填）',
      });
    }
    const scope = toExecutionScope(null, teamId);
    for (const target of request.targets) {
      const startedAt = Date.now();
      try {
        await this.dispatchForTeamTarget(request, target, teamId);
        runtimeMetrics.incCounter(
          'vteam_dispatch_total',
          '协作派发次数（按结果）',
          {
            outcome: 'ok',
          },
        );
        runtimeMetrics.observeHistogram(
          'vteam_dispatch_duration_seconds',
          '协作派发耗时（秒）',
          (Date.now() - startedAt) / 1000,
          { outcome: 'ok' },
        );
      } catch (err) {
        runtimeMetrics.incCounter(
          'vteam_dispatch_total',
          '协作派发次数（按结果）',
          {
            outcome: 'failed',
          },
        );
        runtimeMetrics.observeHistogram(
          'vteam_dispatch_duration_seconds',
          '协作派发耗时（秒）',
          (Date.now() - startedAt) / 1000,
          { outcome: 'failed' },
        );
        void err; // 故意忽略：降级路径，错误原因不改变语义
        const message = this.describeError(err);
        this.logger.error(
          `agent ${target.agentId} dispatch failed: ${message}`,
          (err as Error).stack,
        );
        if (this.sessionTurns && target.sessionId) {
          const failedSessionId = target.sessionId;
          void this.sessionTurns
            .finishRunning(failedSessionId, SESSION_TURN_STATUS.failed, {
              error: message,
            })
            .then(() => this.drainMemberSession(failedSessionId))
            .catch(() => undefined);
        }
        this.emitError({
          taskId: scope,
          agentId: target.agentId,
          error: message,
        });
        await this.broadcastAgentError({
          taskId: scope,
          agentId: target.agentId,
          sessionId: target.sessionId,
          level: 'message',
          errorType: 'dispatch_failed',
          message,
          teamId,
        });
        // 用户消息派发失败（worker 不可达/执行端点被防火墙拦截/无可用 worker 等）：
        // 只在 SSE 上闪一下 agent.error 不够——聊天页成员视角会隐藏页脚状态，刷新/重进
        // 也看不到任何痕迹。补一条落库的 system 消息到触发频道，给出可见、可追溯的反馈。
        if (request.isUserMessage) {
          await this.publishDispatchFailureNotice({
            channelId: request.channelId,
            teamId,
            agentId: target.agentId,
            teamMemberId: target.instanceId ?? null,
            sessionId: target.sessionId ?? null,
            taskId: request.taskId || null,
            reason: message,
          });
        }
      }
    }
    return { replies: [] };
  }

  /**
   * FR-13：agent 互 @ 触发——MCP `notify_agent` 工具调用入口。
   * 双维度：任务维度（taskId 传任务）经任务归属 teamId 触发；团队维度
   * （taskId 缺省、teamId 直传，零任务团队）跳过任务查表、用传入 teamId 直接
   * 触发。两路均经 ensureTeamSession（teamId, targetInstanceId）即建即得团队
   * 会话，复用 dispatch() 单团队入口全链路（assignWorker → createSession/bind
   * → execute → ingress 回流落库+广播，不复制单目标分派逻辑）；单目标失败由
   * dispatch() 统一 emitError + 广播 agent.error。团队路径 taskId 置空 +
   * taskContext 缺省（对齐用户-@ 团队成员触发的 team-scope 约定：工作目录走
   * teams/<teamId>，提示词走【团队接待】段）。
   * 统一返回契约（plan-review todo 3）：本方法内部返回保持 void（不组装
   * triggered——triggered 只在 notifyAgent 层组装）；可选 issueId 由 notifyAgent
   * 透传（派活归属 issue，缺省不阻断；todo 4 消费 issue 锁/去重）。
   * 执行门禁（plan-review todo 4；server-gate-removal todo 3）：kind 缺省 execution。
   * 计划状态不再作为派发前提（plan.status 门已移除）。保留：调用方携带 planHash 且冻结
   * 哈希齐备时比对，不一致即抛错（提示期望/实际短哈希）。review/nudge/wake 豁免。
   * 门禁读错/未装配即 fail-open 放行 + warn（永不转 fail-closed）。
   * 计划表读经 PlanLifecycleService（ModuleRef 懒解析，避免 ChatModule 与
   * TasksModule 静态环；本文件永不直读计划表）。
   */
  async dispatchAgentMention(input: {
    taskId?: string | null;
    /** 团队维度直传（taskId 缺省时必填，跳过任务查表）。 */
    teamId?: string | null;
    /** 群聊频道（触发来源：目标 agent 的 group_post 回复落库+广播走此频道）。 */
    channelId: string;
    /** 消息内容（含 @目标，透传给目标 agent 作为触发 prompt）。 */
    text: string;
    /** 被 @ 的目标成员 id（TeamMember.id，tmm_ 前缀）。 */
    targetInstanceId: string;
    /** 可选 issue 绑定（notify_agent 透传；缺省不阻断，todo 4 消费）。 */
    issueId?: string | null;
    /** 执行分类（缺省 execution；内部唤醒/轮次通知传 wake，评审传 review，催办传 nudge）。 */
    kind?: DispatchExecutionKind;
    /**
     * 平台内部派发（Todo 9 记忆整理）：团队直聊时不注入【团队接待】人格段——
     * 收件方此刻执行的是后台整理任务，不是接待用户开工，教它追问「可以开始了吗」只会污染 prompt。
     * 其余门禁（kind/终态任务/计划哈希）一律不变。缺省 undefined = 存量行为逐字节不变。
     */
    internal?: boolean;
  }): Promise<string> {
    let teamId: string | null = null;
    let taskIdForDispatch: string | null = null;
    let taskStatusForDispatch: string | null = null;
    if (input.taskId) {
      const taskRow = await (this.prisma as any).task.findUnique({
        where: { id: input.taskId },
        select: { teamId: true, status: true },
      });
      teamId = (taskRow as any)?.teamId ?? null;
      if (!teamId) {
        throw new Error(
          `实例 ${input.targetInstanceId} 无团队会话（团队 未知，任务 ${input.taskId}）`,
        );
      }
      taskIdForDispatch = input.taskId;
      taskStatusForDispatch = (taskRow as any)?.status ?? null;
    } else if (input.teamId) {
      teamId = input.teamId;
    } else {
      throw new Error(
        `实例 ${input.targetInstanceId} 无团队会话（团队 未知，任务 未知）`,
      );
    }
    const kind: DispatchExecutionKind = input.kind ?? 'execution';
    if (kind === 'execution' && taskIdForDispatch) {
      // 终态任务门禁：execution 派发绑定 completed/archived 任务即拒绝（零副作用，
      // 位于计划门禁/worker 调用/回执记账之前）；review/nudge/wake 豁免（收尾流量），
      // 缺行（行缺失语义归别处）与无 taskId 照旧放行。终态口径对齐 TASK_STATUS
      // （terminal = completed + archived），先例见 tryAutoRestart 的 in_progress 前置。
      if (
        taskStatusForDispatch === 'completed' ||
        taskStatusForDispatch === 'archived'
      ) {
        throw new Error(
          `任务 ${taskIdForDispatch} 已终态终止 (terminal, status=${taskStatusForDispatch})：execution 派发已拒绝，请主 Agent 调用 task_create 创建新任务后再派发`,
        );
      }
    }
    const ensured = await this.sessionLifecycle.ensureTeamSession(
      teamId,
      input.targetInstanceId,
    );
    // 失败会话先探活再决定「保留 / 重建」（2026-11-25 线上丢上下文事故修复）：
    // 失败≠会话已坏，绝大多数失败要保留同一个引擎会话继续（等价用户说「继续」）。
    if (ensured.status === SESSION_STATUS.failed) {
      await this.reviveIfFailed(ensured.id, {
        teamId,
        teamMemberId: input.targetInstanceId,
      });
    }
    await this.dispatch({
      messageId: await this.idGen.nextId(MESSAGE_ID_PREFIX),
      channelId: input.channelId,
      taskId: taskIdForDispatch ?? '',
      teamId,
      ...(taskIdForDispatch
        ? { taskContext: { taskId: taskIdForDispatch } }
        : {}),
      ...(input.internal ? { internal: true } : {}),
      text: input.text,
      // kind 透传（仅非 execution 时带上，保证既有调用/断言的载荷逐字节不变）：
      // dispatcher 内部据此判定「是否重置自动继续预算」（wake 不重置）。
      ...(kind === 'execution' ? {} : { kind }),
      targets: [
        {
          agentId: ensured.agentId,
          instanceId: input.targetInstanceId,
          sessionId: ensured.id,
        },
      ],
    });
    // 返回被分派的目标会话主键（trigger-unification wake 失败记录）：
    // HookService 落 hook.target.wakeSessionId 以关联后续 agent.error /
    // session.updated(failed)；其余调用方忽略返回值，向后兼容。
    return ensured.id;
  }

  /**
   * 失败会话的复活入口（**薄封装**）：判定与动作都在 SessionLifecycleService
   * 的 reviveFailedSession 里（探活 404 → 重建；否则保留绑定继续）。
   *
   * 为什么放在 dispatcher：这里才知道本轮派发的 team/席位维度（member-scope 会话
   * 的 team_member_id 是「最近席位」，软移除实例行必须用本轮维度）。
   * 永不抛错：复活失败不应阻断这一条消息的派发（最坏沿用旧绑定重试一轮）。
   */
  private async reviveIfFailed(
    sessionId: string,
    dims?: { teamId?: string | null; teamMemberId?: string | null },
  ): Promise<{ revived: boolean; action: 'keep' | 'rebuild' | null } | null> {
    // 单测/精简装配可能只 mock 了 ensure*/bind*：缺该方法时直接跳过（等价 keep），
    // 不让一条 warn 刷满日志（复活本身是增强，不是主链路前置条件）。
    if (typeof this.sessionLifecycle?.reviveFailedSession !== 'function') {
      return null;
    }
    try {
      const result = await this.sessionLifecycle.reviveFailedSession(
        sessionId,
        dims,
      );
      if (result.revived && result.action === 'rebuild') {
        // 重建意味着引擎上下文已丢：清掉内存里针对旧会话的游标/快照，
        // 避免新会话第一轮拿到旧游标（pollCursors）导致漏检。
        this.pollCursors.delete(sessionId);
        this.clearDispatchSnapshotBySession(sessionId);
      }
      return result;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `会话 ${sessionId} 复活判定失败（按保留绑定继续）: ${this.describeError(err)}`,
      );
      return null;
    }
  }

  // ------------------------------------------------------------------
  // 单团队分派入口（Todo 1 收敛：任务路径已删，全量走本区；任务只作数据经 taskContext）
  // ------------------------------------------------------------------

  /**
   * team-mode 主成员判定（触发选择）：team.mainAgentMemberId → 该成员，否则首位
   * 成员（seq 升序）；团队缺失/空名册/主成员悬空 → null。语义对齐 chat.service
   * buildMainAgentTrigger 团队分支（mainAgentMemberId 优先，否则首位）。
   */
  /**
   * P3 轮次收口 + 续跑：仅在 member scope 生效。
   * 收口当前在飞轮次后 drain 下一条 pending（无 pending 则空转）。
   */
  private async finishTurnAndDrain(
    sessionId: string | undefined,
    status: 'done' | 'failed' | 'cancelled' | 'expired',
    opts: { error?: string | null; engineMessageId?: string | null } = {},
  ): Promise<void> {
    if (!sessionId || !this.sessionTurns || !isMemberSessionScope()) return;
    try {
      await this.sessionTurns.finishRunning(sessionId, status, opts);
      await this.drainMemberSession(sessionId);
    } catch (err) {
      this.logger.warn(
        `[turn] 收口/续跑失败 session=${sessionId}: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * 成员会话待执行轮次 drain：claim 最早 pending → 还原本轮上下文（seat/team/
   * channel/message 文本）→ 以 skipTurn 走同一派发链路。每会话只推一轮，
   * 其余留到下轮完成回调继续——不做优先级/位次/限流。
   */
  private async drainMemberSession(sessionId: string): Promise<void> {
    const turns = this.sessionTurns;
    if (!turns || !isMemberSessionScope()) return;
    const session = await (this.prisma as any).session.findUnique({
      where: { id: sessionId },
      select: {
        memberId: true,
        agentId: true,
        seatId: true,
        currentTeamId: true,
        currentTaskId: true,
        currentChannelId: true,
      },
    });
    if (!session?.memberId) return;
    for (let i = 0; i < 5; i += 1) {
      const claimed = await turns.claimNext(sessionId);
      if (!claimed) return;
      try {
        const seatId = claimed.seatId ?? session.seatId;
        const teamId = claimed.teamId ?? session.currentTeamId;
        if (!seatId || !teamId) {
          await turns.finish(claimed.id, SESSION_TURN_STATUS.failed, {
            error: 'turn_missing_context',
          });
          continue;
        }
        const seat = await (this.prisma as any).teamMember.findUnique({
          where: { id: seatId },
          select: { agentId: true },
        });
        if (!seat?.agentId) {
          await turns.finish(claimed.id, SESSION_TURN_STATUS.failed, {
            error: 'turn_seat_missing',
          });
          continue;
        }
        let text = '';
        if (claimed.messageId) {
          const msg = await (this.prisma as any).message.findUnique({
            where: { id: claimed.messageId },
            select: { content: true },
          });
          const content = msg?.content as
            { text?: unknown; parts?: unknown } | string | null;
          text =
            typeof content === 'string'
              ? content
              : typeof content?.text === 'string'
                ? content.text
                : '';
        }
        if (!text.trim()) {
          await turns.finish(claimed.id, SESSION_TURN_STATUS.failed, {
            error: 'turn_message_missing',
          });
          continue;
        }
        const channelId = claimed.channelId ?? session.currentChannelId ?? '';
        if (!channelId) {
          await turns.finish(claimed.id, SESSION_TURN_STATUS.failed, {
            error: 'turn_channel_missing',
          });
          continue;
        }
        await this.dispatchForTeamTarget(
          {
            ...(claimed.messageId ? { messageId: claimed.messageId } : {}),
            channelId,
            taskId: claimed.taskId ?? '',
            teamId,
            text,
            targets: [],
          } as DispatchRequest,
          { agentId: seat.agentId, instanceId: seatId, sessionId },
          teamId,
          true,
        );
        // 已推出本轮：等 task.completed/失败回调继续 drain，避免并发执行。
        return;
      } catch (err) {
        this.logger.warn(
          `[turn] drain 轮次 ${claimed.id} 失败: ${this.describeError(err)}`,
        );
        await turns.finish(claimed.id, SESSION_TURN_STATUS.failed, {
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
  }

  async resolveTeamMainMember(teamId: string): Promise<{
    /** 席位 id（tmm_，对外 instanceId 语义） */
    memberId: string;
    agentId: string;
    /** 平台成员 id（mbr_，P3 成员全局会话键；旧席位缺省） */
    platformMemberId?: string | null;
  } | null> {
    const team = await (this.prisma as any).team.findUnique({
      where: { id: teamId },
      select: { mainAgentMemberId: true },
    });
    if (!team) {
      return null;
    }
    if (team.mainAgentMemberId) {
      const main = await (this.prisma as any).teamMember.findFirst({
        where: { id: team.mainAgentMemberId, teamId },
        select: { id: true, agentId: true, memberId: true },
      });
      return main
        ? {
            memberId: main.id,
            agentId: main.agentId,
            ...(main.memberId ? { platformMemberId: main.memberId } : {}),
          }
        : null;
    }
    const first = await (this.prisma as any).teamMember.findFirst({
      where: { teamId },
      orderBy: [{ seq: 'asc' }, { id: 'asc' }],
      select: { id: true, agentId: true, memberId: true },
    });
    return first
      ? {
          memberId: first.id,
          agentId: first.agentId,
          ...(first.memberId ? { platformMemberId: first.memberId } : {}),
        }
      : null;
  }

  /**
   * team-mode 主触发（无任务）：主成员判定 + ensureTeamSession，会话即建即返，
   * 供团队直聊无 @ 时默认触发主 Agent。空名册 → null。
   */
  async buildTeamMainTrigger(teamId: string): Promise<{
    agentId: string;
    instanceId: string;
    sessionId: string;
  } | null> {
    const main = await this.resolveTeamMainMember(teamId);
    if (!main) {
      return null;
    }
    const session =
      isMemberSessionScope() && main.platformMemberId
        ? await this.sessionLifecycle.ensureMemberSession(
            main.platformMemberId,
            { seatId: main.memberId, teamId },
          )
        : await this.sessionLifecycle.ensureTeamSession(teamId, main.memberId);
    return {
      agentId: main.agentId,
      instanceId: main.memberId,
      sessionId: session.id,
    };
  }

  /**
   * team-mode 成员触发（无任务 @-mention）：按 (teamId, teamMemberId) 定位成员 +
   * ensureTeamSession，会话即建即返，供零任务团队 @agent/@all 目标补会话
   * （createMessage 内 no_session → dispatched 翻转用）。
   * 成员缺失即错，不做跨维度回退；会话创建复用
   * ensureTeamSession，无新会话逻辑（与 buildTeamMainTrigger 同形）。
   */
  async buildTeamMemberTrigger(
    teamId: string,
    teamMemberId: string,
  ): Promise<{ agentId: string; instanceId: string; sessionId: string }> {
    const member = await (this.prisma as any).teamMember.findFirst({
      where: { id: teamMemberId, teamId },
      select: { id: true, agentId: true, memberId: true },
    });
    if (!member) {
      throw new Error(`成员 ${teamMemberId} 不在团队 ${teamId} 内`);
    }
    const session =
      isMemberSessionScope() && member.memberId
        ? await this.sessionLifecycle.ensureMemberSession(member.memberId, {
            seatId: member.id,
            teamId,
          })
        : await this.sessionLifecycle.ensureTeamSession(teamId, member.id);
    return {
      agentId: member.agentId,
      instanceId: member.id,
      sessionId: session.id,
    };
  }

  /** team-mode 频道定位：(teamId, teamMemberId) 私聊优先 → team_group 回退；无频道 → null。 */
  private async resolveTeamChannel(teamId: string, teamMemberId: string) {
    const dm = await this.prisma.chatChannel.findFirst({
      where: { teamId, teamMemberId },
      select: { id: true, type: true },
    });
    if (dm) {
      return dm;
    }
    return this.prisma.chatChannel.findFirst({
      where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
      select: { id: true, type: true },
    });
  }

  /**
   * 团队记忆索引（prompt hint 富集专用，2026-09-30 起按受众规则分流）：
   *
   * **受众规则**（`auto_inject=true` 的记忆才有资格进索引）：
   *   - team / global → 仅本团队**主 Agent**（协调者持有全局视角）
   *   - role → 本团队**该岗位的全部 agent**（主 Agent 若绑该岗位同样可见）
   *
   * 形状不变：计数 + **重要度最高的 5 条** description 行拼成索引块，1200 字截断。
   * 排序不再按时间倒序：宽候选池（refCount desc → createdAt desc，take 50）回内存
   * 按 `sortMemoriesByImportance` 精排后截 5 条——「老但高频被引用」的记忆不再沉底，
   * 而 recency 项保证全新未引用的记忆仍有入池机会（不被饿死）。
   * **此处绝不写 refCount**：每轮自动注入都计会让主 Agent 一次会话刷爆指标；
   * 计数只发生在 agent 主动 `memorySearch` 命中时。
   * 仅读记忆表做提示词富集，不改 memorySave/memorySearch 写/可见语义。
   * 失败吞错返 null（无记忆 mock/表异常时分派照常）。
   */
  private async buildTeamMemoryIndex(
    teamId: string,
    audience: { isMainAgent: boolean; roleId: string | null },
  ): Promise<string | null> {
    try {
      // 受众条件：非主 Agent 拿不到 team/global，只能拿自己岗位的 role 记忆。
      const scope: Prisma.MemoryWhereInput[] = [];
      if (audience.isMainAgent) {
        scope.push({ level: 'team', teamId });
        scope.push({ level: 'global' });
      }
      if (audience.roleId) {
        scope.push({ level: 'role', teamId, roleId: audience.roleId });
      }
      // 无任何受众（如未绑岗位的普通成员）→ 返 null，不做全表扫描。
      if (scope.length === 0) return null;
      const where: Prisma.MemoryWhereInput = {
        deletedAt: null,
        autoInject: true,
        OR: scope,
      };

      const [scopeCnt, candidates] = await Promise.all([
        this.prisma.memory.count({ where }),
        // 宽候选池：DB 按单列排（refCount desc → createdAt desc，走
        // idx_memories_ref_count），真正的排序键是跨两列合成的重要度分
        // （memories/memory-importance.ts），SQL 表达不了 → 取 50 条回内存
        // 精排后截到注入预算的 5 条。
        this.prisma.memory.findMany({
          where,
          orderBy: [{ refCount: 'desc' }, { createdAt: 'desc' }],
          take: 50,
          select: {
            id: true,
            level: true,
            description: true,
            content: true,
            tags: true,
            // 重要度排序输入：引用项 refCount + 计龄基准 lastUsedAt ?? createdAt
            refCount: true,
            lastUsedAt: true,
            createdAt: true,
          },
        }),
      ]);
      if (scopeCnt === 0) return null;

      const recent = sortMemoriesByImportance(candidates).slice(0, 5);

      const tagMap = new Map<string, number>();
      for (const r of recent) {
        const tags = Array.isArray(r.tags) ? (r.tags as string[]) : [];
        for (const t of tags) tagMap.set(t, (tagMap.get(t) ?? 0) + 1);
      }
      const topTags = [...tagMap.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([k]) => k);
      const lines = recent.map(
        (r) =>
          `- [${r.level}] ${r.description || String(r.content).slice(0, 60)} (tags:${Array.isArray(r.tags) ? (r.tags as string[]).join(',') : '-'})`,
      );
      let memoryIndex =
        `【自动注入记忆 ${scopeCnt} 条${topTags.length ? ` Top tags:${topTags.join(',')}` : ''}】\n` +
        (lines.length
          ? lines.join('\n') +
            '\n按需用 vteam_memory(action:"list") 拉正文，摘要命中再取 content。'
          : '暂无记忆正文。');
      if (memoryIndex.length > 1200) memoryIndex = memoryIndex.slice(0, 1200);
      return memoryIndex;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.debug(
        `记忆索引构建失败 team=${teamId}，返回 null：${this.describeError(err)}`,
      );
      return null;
    }
  }

  /**
   * 单团队入口单目标分派：会话按 (teamId, teamMemberId) 经
   * ensureTeamSession 即建即得；任务只作数据（request.taskContext?.taskId 透传
   * execute/回流归因，不参与会话/注册/watchdog 键）；主判定走团队门（session
   * 团队成员 == team.mainAgentMemberId）；工作目录按任务隔离
   * （taskContext.taskId → <根>/tasks/<taskId>，无任务 → <根>/teams/<teamId>）；
   * 执行注册/watchdog/loading 事件键走 `team:<teamId>` 作用域。
   */
  private async dispatchForTeamTarget(
    request: DispatchRequest,
    target: {
      agentId: string;
      sessionId: string | null;
      instanceId?: string | null;
    },
    teamId: string,
    /** 内部 drain 已认领轮次时置 true，避免二次 enqueue。 */
    skipTurn = false,
  ): Promise<void> {
    const scope = toExecutionScope(null, teamId);
    // team-mode 仅取 teamMemberId，缺失即错，不回退
    const teamMemberId = target.instanceId ?? null;
    if (!teamMemberId) {
      throw new Error(
        `团队直聊分派缺少成员 id（团队 ${teamId}，target.instanceId 必填，不回退）`,
      );
    }

    // 1. 会话：member scope 优先成员全局会话（一成员一 session，跨群复用）；
    //    否则 target.sessionId 缺失 → ensureTeamSession 即建；存在 → 校验归属。
    const memberScope = isMemberSessionScope();
    const seatRow = memberScope
      ? await (this.prisma as any).teamMember.findUnique({
          where: { id: teamMemberId },
          select: { memberId: true },
        })
      : null;
    const platformMemberId = (seatRow?.memberId ?? null) as string | null;
    const useMemberSession = memberScope && !!platformMemberId;

    let sessionId = target.sessionId;
    if (useMemberSession) {
      const ensured = await this.sessionLifecycle.ensureMemberSession(
        platformMemberId as string,
        {
          seatId: teamMemberId,
          teamId,
          channelId: request.channelId,
          taskId: request.taskId || null,
        },
      );
      sessionId = ensured.id;
    } else if (!sessionId) {
      const ensured = await this.sessionLifecycle.ensureTeamSession(
        teamId,
        teamMemberId,
      );
      sessionId = ensured.id;
    }
    /** 成员全局会话绑定时的归属维度：用本轮 team/seat，不用 Session 上的「最近席位」。 */
    const bindDims = useMemberSession ? { teamId, teamMemberId } : undefined;
    /** 保持旧调用 3 参数签名（单测按 3 参断言），仅在 member scope 下追加归属维度。 */
    const bindSession = (instanceId: string) =>
      bindDims
        ? this.sessionLifecycle.bindSessionToWorker(
            sessionId,
            workerId as string,
            instanceId,
            bindDims,
          )
        : this.sessionLifecycle.bindSessionToWorker(
            sessionId,
            workerId as string,
            instanceId,
          );
    let session = await (this.prisma as any).session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        memberId: true,
        status: true,
        workerId: true,
        instanceRef: true,
        teamId: true,
        teamMemberId: true,
      },
    });

    // 失败会话先探活再决定「保留 / 重建」（2026-11-25 线上丢上下文事故修复）：
    // 失败≠会话已坏。绝大多数失败（上游 400/中断/静默）引擎会话仍然健康，必须保留
    // 同一个 instanceRef 继续——用户口径是「像我说继续那样」，不是换一个新大脑。
    // 只有探活 404（opencode 会话确实没了）或同一会话连续失败达阈值（DSH 坏会话
    // 不体现 404）才清绑定重建。探测属网络 IO，故在事务外；处置后**重读**绑定字段，
    // 否则会把旧的（可能引擎侧已删）会话 id 当成本轮投递目标。
    if (session?.status === SESSION_STATUS.failed) {
      const revived = await this.reviveIfFailed(sessionId, {
        teamId,
        teamMemberId,
      });
      if (revived?.action === 'rebuild') {
        session = await (this.prisma as any).session.findUnique({
          where: { id: sessionId },
          select: {
            id: true,
            memberId: true,
            status: true,
            workerId: true,
            instanceRef: true,
            teamId: true,
            teamMemberId: true,
          },
        });
      }
    }
    if (useMemberSession) {
      if (!session || session.memberId !== platformMemberId) {
        throw new Error(
          `成员全局会话 ${sessionId} 与成员 ${platformMemberId} 不匹配，无法分派`,
        );
      }
    } else if (
      !session ||
      session.teamMemberId !== teamMemberId ||
      (session.teamId ?? null) !== teamId
    ) {
      throw new Error(
        `会话 ${sessionId} 与团队成员 ${teamMemberId} 不匹配（团队 ${teamId}），无法分派`,
      );
    }

    // ── P3 轮次台账（member scope）：消息到达即入队；无在飞则认领执行，有在飞则留在
    // pending，由上一轮 finish 后 drain。**不拒绝、不排队拦截用户消息**——消息已落库，
    // 这里只决定「现在执行还是稍后执行」。
    if (useMemberSession && this.sessionTurns && !skipTurn) {
      const turn = await this.sessionTurns.enqueue({
        sessionId,
        memberId: platformMemberId as string,
        seatId: teamMemberId,
        teamId,
        channelId: request.channelId,
        taskId: request.taskId || null,
        messageId: request.messageId ?? null,
      });
      const claimed = await this.sessionTurns.claimNext(sessionId);
      if (!claimed) {
        // 已有在飞轮次：本轮保持 pending，完成回调里 drain 继续。
        this.logger.log(
          `[turn] session=${sessionId} 已有在飞轮次，本轮 seq=${turn.seq} 待执行`,
        );
        return;
      }
      if (claimed.id !== turn.id) {
        // 历史遗留 pending（崩溃/重启）：先让最早一轮执行，本条等下一轮 drain。
        this.logger.warn(
          `[turn] session=${sessionId} 认领到更早轮次 ${claimed.id}（seq=${claimed.seq}），本轮 seq=${turn.seq} 顺延`,
        );
        return;
      }
    }

    // 2. 定位 worker：已绑复用，未绑/残留 pending 则分配 + 首次 bind 占位
    const hasStalePending = session.instanceRef === PENDING_INSTANCE_REF;
    let workerId = session.workerId;
    let opencodeSessionId =
      !hasStalePending &&
      session.instanceRef &&
      session.instanceRef !== PENDING_INSTANCE_REF
        ? session.instanceRef
        : null;

    // 成员级模型覆盖优先（teamMember.overrideModelId，会话页「修改 agent 模型」落库字段），
    // 其次 taskContext 透传，最后回退 agent 模板 defaultModelId。
    // 查询缺失/失败不阻断分派：回退后续解析（覆盖查询本属增强，非主链路）。
    const memberOverride = teamMemberId
      ? await this.resolveMemberOverrideModelId(teamMemberId)
      : null;
    // 群聊默认模型：成员未设置时兜底（still 高于任务/Agent 默认）。
    const teamDefaultModel = await this.resolveTeamDefaultModelId(teamId);
    // 任务级模型覆盖同样校验存在/启用；失效则继续沿 Agent 默认链解析
    const taskOverrideModel = await this.toProviderModelRef(
      request.taskContext?.overrideModelId,
    );
    const agentModelId =
      memberOverride ??
      teamDefaultModel ??
      taskOverrideModel ??
      (await this.resolveAgentModelId(target.agentId));

    // ── 首选 worker 两级解析（team-worker-node Todo 5）────────────────────────
    // 优先级链即用户决策：成员显式（TeamMember.preferredWorkerId）> 团队
    // （Team.preferredWorkerId）> 未设（undefined，行为与引入本特性前逐字节一致）。
    // 两个 resolver 均 fail-open：查询缺失/失败只 logger.warn 后返回 null，绝不
    // 阻断分派，也不把失败升级成 fail-closed——置顶只是「候选内偏好」，能否生效
    // 由 WorkersService.assignWorker 的四道既有过滤（在线/容量/opencodeVersion/
    // 模型）裁决，未命中即被忽略并 warn 回退自动调度。
    // ?? 短路：成员有值时不再查团队（省一次 DB 往返）。
    const preferredWorkerId =
      (await this.resolveMemberPreferredWorkerId(teamMemberId)) ??
      (await this.resolveTeamPreferredWorkerId(teamId)) ??
      undefined;
    // modelId 行为保持不变：preferredWorkerId 未设时本对象与今日逐字节一致。
    const assignmentReq: AssignmentRequirement = {
      ...(agentModelId ? { modelId: agentModelId } : {}),
      ...(preferredWorkerId ? { preferredWorkerId } : {}),
    };

    // 三条必须如实记住的语义（勿改）：
    // ① 置顶**同时治理离线重分配**：下面离线分支里第二次 assignWorker 复用同一个
    //    assignmentReq，因此已绑定会话在其节点离线后会被拉回置顶节点——这不是新
    //    分支，只是同一对象被复用。
    // ② 置顶**也治理健康会话的迁移**（2026-10 反转旧语义）：团队会话按
    //    (teamId, teamMemberId) 经 ensureTeamSession 永久复用，节点只在**首次
    //    绑定**那一刻选一次 → 用户改了团队/成员的 worker 节点后，老会话仍钉在
    //    老节点上跑（用户报「改了团队的 worker 节点不生效，还在老节点上跑」）。
    //    故分派时若发现当前绑定与解析出的偏好不一致，就把会话迁到首选节点
    //    （见下方「首选 worker 迁移」块）。旧语义「改设置不主动重绑健康会话」
    //    已作废：那条守护栏正是本 bug 的成因。
    // ③ 偏好**永远是软偏好**：首选节点离线/容量不足/版本或模型不匹配时，
    //    assignWorker 会回退自动调度结果，此时保持当前绑定不动并 warn；绝不因
    //    偏好抛「无可用 worker」、绝不把偏好升级成硬绑定。

    // 本次分派是否已由 assignWorker 裁决过节点：首次绑定分支与离线重分配分支
    // 各裁决一次，两处的裁决结果都已含置顶偏好 → 迁移块不得重复裁决（多一次
    // 调度器调用，且会覆盖刚解绑重分配的语义）。
    let workerResolvedByAssignWorker = false;

    if (!workerId || hasStalePending) {
      workerId = await this.workersService.assignWorker(assignmentReq);
      workerResolvedByAssignWorker = true;
      if (!workerId) {
        throw new Error(
          '无可用 worker：请先启动 worker 节点（mock 降级需 WORKER_MOCK_FALLBACK）',
        );
      }
      await bindSession(PENDING_INSTANCE_REF);
    }

    // 复用已绑定 worker 的在线校验 + 离线重分配（同 task-mode 时序）
    let workerRow = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: {
        id: true,
        status: true,
        capabilities: true,
        defaultModelId: true,
      },
    });
    if (!workerRow || workerRow.status === WORKER_STATUS.OFFLINE) {
      const staleWorkerId = workerId;
      this.logger.warn(
        `agent ${target.agentId} 绑定的 worker ${staleWorkerId} 不可用` +
          `${workerRow ? '（offline）' : '（不存在）'}，解绑并重新分配 worker`,
      );
      // **dsh 引擎不丢弃 instanceRef**（关键）：
      // DSH 的会话持久化在 `$DSH_HOME/sessions/` 磁盘上，worker 重启后可
      // `session/resume` 续用；而 unbindSession 会清空 instanceRef ⇒ 下次派发
      // 走 createSession 新建会话 ⇒ DSH 侧累积孤儿会话（实测：一轮试用后
      // 5 个 vteam 会话对应 9 个 DSH 会话文件）。
      // 故对 dsh 引擎只换 worker，保留会话引用；opencode 引擎维持既有行为
      // （其会话在 serve 进程内存里，重启确实失效）。
      const engine = (
        workerRow?.capabilities as { engine?: string } | undefined
      )?.engine;
      if (engine === 'dsh') {
        this.logger.log(
          `[dsh] worker ${staleWorkerId} 离线但保留会话引用 ${String(session.instanceRef)}（重启后可 resume）`,
        );
        workerId = await this.workersService.assignWorker(assignmentReq);
        workerResolvedByAssignWorker = true;
        if (!workerId) {
          throw new Error(
            '无可用 worker：请先启动 worker 节点（mock 降级需 WORKER_MOCK_FALLBACK）',
          );
        }
        workerRow = await this.prisma.worker.findUnique({
          where: { id: workerId },
          select: {
            id: true,
            status: true,
            capabilities: true,
            defaultModelId: true,
          },
        });
        if (!workerRow) {
          throw new Error(`worker ${workerId} 不存在`);
        }
        opencodeSessionId = null;
        await bindSession(PENDING_INSTANCE_REF);
      } else {
        // opencode 引擎：先裁决新节点，再尝试把旧节点上的 opencode 会话迁移过去
        // （T7；源已离线时迁移门快速返回 migrated:false），失败/未启用时回退既有
        // 「解绑 + 新节点重建」行为。
        workerId = await this.workersService.assignWorker(assignmentReq);
        workerResolvedByAssignWorker = true;
        if (!workerId) {
          throw new Error(
            '无可用 worker：请先启动 worker 节点（mock 降级需 WORKER_MOCK_FALLBACK）',
          );
        }
        workerRow = await this.prisma.worker.findUnique({
          where: { id: workerId },
          select: {
            id: true,
            status: true,
            capabilities: true,
            defaultModelId: true,
          },
        });
        if (!workerRow) {
          throw new Error(`worker ${workerId} 不存在`);
        }
        const offlineMigration = this.sessionMigration
          ? await this.sessionMigration.migrateIfNeeded({
              session: {
                id: sessionId,
                workerId: staleWorkerId,
                instanceRef:
                  opencodeSessionId ?? session.instanceRef ?? null,
                busyState:
                  (session as { busyState?: string | null }).busyState ?? null,
              },
              targetWorkerId: workerId,
              trigger: 'offline',
            })
          : undefined;
        if (offlineMigration?.migrated === true) {
          opencodeSessionId =
            offlineMigration.instanceRef ?? opencodeSessionId;
          this.logger.log(
            `[worker-migrate] 成员 ${teamMemberId}（session=${sessionId}）会话随离线重分配迁移：` +
              `worker ${staleWorkerId} → ${workerId}（ses=${String(opencodeSessionId)}，上下文保留）`,
          );
        } else {
          await this.sessionLifecycle.unbindSession(sessionId);
          opencodeSessionId = null;
          await bindSession(PENDING_INSTANCE_REF);
        }
      }
    }

    // ── 首选 worker 迁移（语义②落地）────────────────────────────────────────
    // 三道门同时成立才迁：
    //  a) 本次分派尚未经 assignWorker 裁决过节点（workerResolvedByAssignWorker）
    //     ——那一次裁决结果已含置顶偏好，再裁决既多余又会覆盖刚重分配的语义；
    //  b) 有明确首选节点且与当前绑定不一致（workerId !== preferredWorkerId）
    //     ——一致则无事可做；未设置首选则保持现状（优先级链第三档「现状」，
    //     绝不反向迁回自动调度）；
    //  c) 该成员在当前节点上没有执行在飞——迁移会换节点重建 opencode 会话，
    //     在飞执行被换掉就丢上下文，故在飞时只跳过本次迁移（下次分派再迁）。
    //     ⚠️ 在飞**不等于本次分派被丢弃**：分派守卫（busyInFlight）改为注入模式，
    //     本条消息直送进**当前节点**上那个在飞的 opencode 会话（execute 带
    //     inFlight 标记），当前回合照常跑完；迁移顺延到下一次**不在飞**的分派
    //     ⇒ 上下文不丢、偏好最终也会落地。
    // 迁移动作（T7）：先经 SessionMigrationService.migrateIfNeeded 惰性迁移旧
    //  opencode 会话（保留 ses_ 与上下文）；迁移未生效（disabled/locked/busy/
    //  degraded/…）才回退既有降级：unbindSession（软删旧 TaskGroupInstance + 清
    //  workerId/instanceRef）→ bindSessionToWorker(PENDING) → 后续 createSession
    //  在**新节点**重建 opencode 会话并回写真实 instanceRef。
    if (
      !workerResolvedByAssignWorker &&
      preferredWorkerId &&
      workerId !== preferredWorkerId &&
      !this.isAgentExecuting(workerId, scope)?.has(teamMemberId)
    ) {
      const previousWorkerId = workerId;
      const migratedWorkerId =
        await this.workersService.assignWorker(assignmentReq);
      if (migratedWorkerId && migratedWorkerId === preferredWorkerId) {
        // T7：先尝试惰性迁移旧节点上的 opencode 会话到首选节点（保留 ses_ 与
        // 上下文）；未启用/失败/降级时回退既有「解绑 + 新节点重建」行为。
        const preferenceMigration = this.sessionMigration
          ? await this.sessionMigration.migrateIfNeeded({
              session: {
                id: sessionId,
                workerId: previousWorkerId,
                instanceRef:
                  opencodeSessionId ?? session.instanceRef ?? null,
                busyState:
                  (session as { busyState?: string | null }).busyState ?? null,
              },
              targetWorkerId: migratedWorkerId,
              trigger: 'preference',
            })
          : undefined;
        workerId = migratedWorkerId;
        // 重读新节点行：capabilities（能力位门控）与 defaultModelId（模型兜底
        // 来源）必须来自新节点——沿用旧节点的值就是「跑在新节点、用旧节点配置」
        const migratedRow = await this.prisma.worker.findUnique({
          where: { id: workerId },
          select: {
            id: true,
            status: true,
            capabilities: true,
            defaultModelId: true,
          },
        });
        if (migratedRow) {
          workerRow = migratedRow;
        } else {
          // 极罕见竞态：新节点行在迁移瞬间消失 → 不抛（偏好不得阻断分派），
          // 沿用迁移前的行兜底；下一次分派会走「worker 不存在」分支自动重分配
          this.logger.warn(
            `[preferred-worker-migrate] 首选 worker ${workerId} 行在迁移后消失` +
              `（member=${teamMemberId} session=${sessionId}），沿用迁移前行信息，后续分派将自动重分配`,
          );
        }
        if (preferenceMigration?.migrated === true) {
          // 迁移已把 Session.workerId 重绑到目标节点、instanceRef 保持不变；
          // 不得再 unbind / 置空 / 绑 pending（否则会丢上下文并新建会话）。
          opencodeSessionId =
            preferenceMigration.instanceRef ?? opencodeSessionId;
          this.logger.log(
            `[preferred-worker-migrate] 成员 ${teamMemberId}（session=${sessionId}，ses=${String(opencodeSessionId)}）` +
              `会话已迁移：worker ${previousWorkerId} → 首选 worker ${workerId}` +
              `（上下文保留，不重建 opencode 会话）`,
          );
        } else {
          // 迁移未生效（disabled/locked/busy/degraded/…）→ 保持既有降级行为：
          // 解绑旧绑定 + 在新节点重建 opencode 会话。
          await this.sessionLifecycle.unbindSession(sessionId);
          // 旧 instanceRef 属于旧节点，不能复用 → 强制在新节点重建 opencode 会话
          opencodeSessionId = null;
          await bindSession(PENDING_INSTANCE_REF);
          this.logger.warn(
            `[preferred-worker-migrate] 成员 ${teamMemberId}（session=${sessionId}）` +
              `从 worker ${previousWorkerId} 迁移到首选 worker ${workerId}` +
              `（会话迁移未生效 reason=${preferenceMigration?.reason ?? 'no_service'}；` +
              `opencode 会话在新节点重建，平台侧消息历史保留）`,
          );
        }
      } else {
        // 软回退：首选节点当前不可用（离线/容量/版本/模型过滤未通过）→
        // assignWorker 回退到自动调度结果（≠ 首选）→ 保持当前绑定不动
        this.logger.warn(
          `[preferred-worker-migrate] 成员 ${teamMemberId}（session=${sessionId}）` +
            `首选 worker ${preferredWorkerId} 当前不可用（离线/容量/版本/模型过滤未通过，` +
            `assignWorker 裁决为 ${migratedWorkerId ?? 'null'}），保持当前绑定 ${previousWorkerId} 不变`,
        );
      }
    }
    const worker: WorkerEndpointRef = {
      id: workerId,
      capabilities: workerRow.capabilities,
    };

    // 分发守卫：同一团队成员同一时刻只允许一次在飞执行（防止同会话并发 /execute 造成负载虚高）。
    // 守卫命中（busyInFlight）不排队、不丢弃：后续组装照走，在 execute 分叉点以注入
    // 模式把消息直送进在飞的 opencode 会话（opencode 1.x 运行循环下一 step 消化）。
    // 仅当在飞会话的实例引用缺失（异常态，无法定位注入目标）时兜底回退常规派发。
    const busyInFlight =
      this.isAgentExecuting(workerId, scope)?.has(teamMemberId) === true;
    // B 层（y 补强）：在飞登记可能泄漏（首字超时后未被清理）。进入轻路径前
    // **交叉校验会话真实状态**——只有 DB 里该会话仍 status='running' 才认为
    // 确有执行在飞；否则清理泄漏登记并走常规执行（保证消息有事件与落库）。
    //
    // 为什么必须校验：inFlight 轻路径是 fire-and-forget（不上送事件、不写消息），
    // 若误判则消息**静默消失**（实测：用户发消息永远无回复）。
    let staleInFlight = false;
    if (busyInFlight && opencodeSessionId) {
      try {
        const row = await this.prisma.session.findUnique({
          where: { id: sessionId },
          select: { status: true },
        });
        staleInFlight = row?.status !== 'running';
      } catch (err) {
        // 查询失败按"有在飞"处理（保守：不改变既有时序）；错误原因不改变语义
        void err;
        staleInFlight = false;
      }
      if (staleInFlight) {
        this.logger.warn(
          `[dispatch-guard] 成员 ${teamMemberId} 的在飞登记已泄漏` +
            `（会话 ${sessionId} 实际 status≠running）→ 清理登记并走常规执行`,
        );
        this.unregisterExecution(workerId, scope, teamMemberId);
      }
    }
    // 私聊（DM）不做「注入在飞会话」：私聊的消息必须逐条走完整派发/回流，
    // 否则一次执行登记泄漏后，后续私聊会被当成“注入”送进空闲会话，模型不会再
    // 产生终态事件，表现为「发了没回复」。群聊保留注入优化。
    const sourceChannelType = (
      await (this.prisma as any).chatChannel.findUnique({
        where: { id: request.channelId },
        select: { type: true },
      })
    )?.type as string | null;
    const injectFlight =
      busyInFlight &&
      !!opencodeSessionId &&
      !staleInFlight &&
      sourceChannelType !== CHANNEL_TYPE.private;
    if (busyInFlight && !opencodeSessionId) {
      this.logger.warn(
        `[dispatch-guard] 成员 ${teamMemberId}（team=${teamId} worker=${workerId}）已有执行在飞，但会话实例引用缺失，回退常规派发`,
      );
    }
    if (injectFlight) {
      this.logger.warn(
        `[dispatch-guard] 成员 ${teamMemberId}（team=${teamId} worker=${workerId}）已有执行在飞，本次消息直送在飞 opencode 会话（session=${opencodeSessionId}）`,
      );
    }
    if (!injectFlight) {
      this.registerExecution(workerId, scope, teamMemberId);
    }

    // B2 可观测（team-worker-node Todo 5）：agentModelId === null（成员/任务/agent
    // 链皆无模型）且置顶实际生效（最终 workerId 即 preferredWorkerId）时，下面兜底
    // 表达式 `agentModelId ?? workerRow.defaultModelId ?? null` 的来源从「自动调度
    // 选中的 worker」变成「置顶 worker」——兜底来源的这次切换必须可见，否则该
    // worker 的模型表现变化无从归因。
    if (
      agentModelId === null &&
      preferredWorkerId &&
      workerId === preferredWorkerId
    ) {
      this.logger.warn(
        `首选 worker ${workerId} 已生效，但成员/任务/agent 链均未解析出模型，` +
          `最终模型取自该 worker 的 defaultModelId=${workerRow.defaultModelId ?? null}`,
      );
    }

    // Worker 默认模型兜底同样校验存在/启用：模型删除后不再把失效引用下发给 worker
    const workerFallbackModel =
      agentModelId === null
        ? await this.toProviderModelRef(workerRow.defaultModelId)
        : null;
    const model = this.toModelSelection(
      agentModelId ?? workerFallbackModel ?? null,
    );

    // 3. 提示词：单触发器——任务段 + team 段按 taskContext 有无拼接；
    // 群聊触发指令二选一（任务模式 GROUP 版 / 团队直聊 TEAM 版）。
    const taskIdForPrompt = request.taskContext?.taskId ?? '';
    const promptBlocks: string[] = [];
    if (taskIdForPrompt) {
      promptBlocks.push(
        `【任务上下文】你的当前任务 ID：${taskIdForPrompt}。` +
          '需要群聊历史/文档库/任务信息时，调用 vteam 的 vteam_chat_history / vteam_doclib / vteam_task_context 工具（传 taskId）。' +
          '需要向群聊发布消息时调用 vteam 的 vteam_group_post 工具。',
      );
    } else {
      promptBlocks.push(
        `【团队上下文】你当前在团队 ${teamId} 直聊（无任务）。` +
          '需要群聊历史时调用 vteam_chat_history（传 teamId）；需要向群聊发布时调用 vteam_group_post（传 teamId）。',
      );
    }
    const sourceChannel = await this.prisma.chatChannel.findUnique({
      where: { id: request.channelId },
      select: { type: true },
    });
    // 私聊来源：明确告诉模型「这是私聊，不是群聊」，并附上该成员所在的所有群聊。
    // 目的（用户预期）：① 私聊回复直接回私聊，不调用 group_post 发到群；② 成员在多个群时
    // 知道每个群的 teamId / 席位 selfInstanceId / 群聊频道，需要时能自行选择往哪个群发。
    if (sourceChannel?.type === CHANNEL_TYPE.private) {
      promptBlocks.push(
        '【私聊上下文】本条消息来自成员私聊（不是群聊）。你的回复会直接回到这个私聊窗口；' +
          '**不要调用 vteam_group_post 把私聊回复发到群聊**。' +
          '只有用户明确要求「发到某个群」时，才按下方群聊清单选择目标群并调用 vteam_group_post' +
          '（传对应 teamId 与 selfInstanceId）。',
      );
      const sessionMemberId =
        (session as { memberId?: string | null }).memberId ?? null;
      if (sessionMemberId) {
        const seats = await (this.prisma as any).teamMember.findMany({
          where: { memberId: sessionMemberId },
          select: {
            id: true,
            teamId: true,
            alias: true,
            team: { select: { name: true } },
          },
          orderBy: { createdAt: 'asc' },
        });
        if (Array.isArray(seats) && seats.length > 0) {
          const teamIds = [...new Set(seats.map((x: any) => x.teamId))];
          const groupChannels = await (this.prisma as any).chatChannel.findMany(
            {
              where: {
                teamId: { in: teamIds },
                type: CHANNEL_TYPE.team_group,
                deletedAt: null,
              },
              select: { id: true, teamId: true },
            },
          );
          const channelByTeam = new Map<string, string>(
            (groupChannels ?? []).map((c: any) => [c.teamId, c.id]),
          );
          const lines = seats.map((seat: any) => {
            const teamName = seat.team?.name ?? seat.teamId;
            return `- 团队「${teamName}」（teamId=${seat.teamId}）：你在该群的席位 selfInstanceId=${seat.id}，群聊频道=${channelByTeam.get(seat.teamId) ?? '（暂无群频道）'}`;
          });
          promptBlocks.push(
            `【你所在的群聊】你同时属于以下 ${seats.length} 个群聊：\n${lines.join('\n')}`,
          );
        }
      }
    }

    if (
      sourceChannel?.type === CHANNEL_TYPE.team_group &&
      !request.text.includes('[WeCom:')
    ) {
      // 互斥优先级 wecom 优先：企微消息走 wecom_reply 单通道，不再叠加群聊指令
      //（GROUP/TEAM_GROUP 二选一逻辑保持不变，仅在非企微时注入）。
      promptBlocks.push(
        taskIdForPrompt
          ? GROUP_TRIGGER_INSTRUCTION
          : TEAM_GROUP_TRIGGER_INSTRUCTION,
      );
    }
    if (request.text.includes('[WeCom:')) {
      const wecomMatch = /\[WeCom:([^\]]+)\]/.exec(request.text);
      const rawLabel = wecomMatch ? wecomMatch[1].trim() : '';
      // 新格式 `[WeCom:用户名|from 群聊|from 私聊]`；旧格式 `[WeCom:用户名]` 仍兼容
      // （无 | → 来源留空，不渲染来源括注）。展示名可能含 |，故按最后一个 | 切。
      const sepIdx = rawLabel.lastIndexOf('|');
      const wecomUserLabel = (
        sepIdx >= 0 ? rawLabel.slice(0, sepIdx) : rawLabel
      ).trim();
      const sourceRaw =
        sepIdx >= 0
          ? rawLabel
              .slice(sepIdx + 1)
              .trim()
              .replace(/^from\s*/i, '')
          : '';
      const sourceNote = sourceRaw ? `（来源：${sourceRaw}）` : '';
      // team_view 参数随会话模式不同：任务内传 taskId（团队由任务归属推导），
      // 团队直聊传 teamId。只给「怎么查」的工具指引，不注入任何身份数据。
      const teamViewHint = taskIdForPrompt
        ? '调用 vteam_team_view（传 taskId）查看 externalUsers'
        : '调用 vteam_team_view（团队直聊传 teamId）查看 externalUsers';
      const identityHint = `需要了解该外部用户的姓名/岗位/所属公司/联系方式时，${teamViewHint}，不要凭展示名猜测；这是按需查询工具，身份资料不会自动注入。`;
      const tailored = wecomUserLabel
        ? `【企微消息】此消息来自企业微信用户 ${wecomUserLabel}${sourceNote} via WeCom，请务必使用 vteam_wecom_reply 工具回复（并传 replyToUser="${wecomUserLabel}" 精确回复该用户），不要使用 vteam_group_post，以确保用户在企微端收到@回复。${identityHint}`
        : WECOM_TRIGGER_INSTRUCTION;
      promptBlocks.push(tailored);
      // C（问题 2）：把该席位名下未答复的外部消息聚合成带序号的问题清单，
      // 强制逐条作答。读失败只是少一段增强，不阻断分派。
      if (this.externalQuestions) {
        try {
          const pending = await this.externalQuestions.listPending({
            teamId,
            toInstanceId: teamMemberId,
            limit: 10,
          });
          const block = buildExternalQuestionListBlock(pending);
          if (block) promptBlocks.push(block);
        } catch {
          // 账本读失败不阻断分派
        }
      }
    }
    promptBlocks.push(request.text);
    const prompt = promptBlocks.join('\n\n');

    // 展示回写：把「实际发给模型的完整组装消息」（上下文块 + 用户原文）落回触发
    // 消息的 content.text——前端原样渲染content.text，用户消息行即完整可见
    // （此前只存原文，DM 里看不到【任务上下文】【群聊回复要求】等注入块）。
    // parts 保原样（user 行恒 []，读取式保留防未来形态回归）；无 messageId/无上下文
    // 块（prompt === 原文）时不写，避免无谓 UPDATE。
    if (request.messageId && prompt !== request.text) {
      try {
        const sourceRow = await this.prisma.message.findFirst({
          where: { id: request.messageId },
          select: { content: true },
        });
        const prevParts = Array.isArray(
          (sourceRow?.content as { parts?: unknown } | null | undefined)?.parts,
        )
          ? ((sourceRow?.content as { parts: unknown[] }).parts ?? [])
          : [];
        await this.prisma.message.update({
          where: { id: request.messageId },
          data: {
            content: {
              text: prompt,
              parts: prevParts,
            } as Prisma.InputJsonValue,
          },
        });
      } catch (err) {
        void err; // 故意忽略：降级路径，错误原因不改变语义
        // 回写失败不影响主链路（prompt 已发给 worker；仅展示少一段上下文）。
        this.logger.warn(
          `组装消息回写展示失败 message=${request.messageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 4. loading(thinking)：团队 scope 广播 + team: 作用域事件
    await this.realtime.broadcast(
      EVENT_TYPES.AGENT_LOADING,
      {
        taskId: scope,
        agentId: target.agentId,
        instanceId: teamMemberId,
        sessionId,
        phase: 'thinking',
      },
      { type: 'team', id: teamId } as any,
    );
    this.emitLoading({
      taskId: scope,
      agentId: target.agentId,
      instanceId: teamMemberId,
      sessionId,
      phase: 'thinking',
    });

    // 6. 工作目录（任务隔离保留：taskContext.taskId → tasks/<taskId>；
    // 无任务 → teams/<teamId>）+ 身份/名册/主判定（task 查询全部跳过；空名册 = 空列表）
    const teamWorkDir = await this.resolveAgentWorkDir(
      request.taskContext?.taskId ?? '',
      teamId,
    );
    const agentRow = await this.prisma.agent.findUnique({
      where: { id: target.agentId },
      select: {
        id: true,
        name: true,
        prompt: true,
        persona: true,
        agentKey: true,
      },
    });
    const agentIdentity: AgentIdentityInfo = {
      id: target.agentId,
      name: agentRow?.name ?? null,
      // 标签 key-derived（todo 10）：agentKey 命中内置名空间 → key；自定义/缺席 → ''。
      // 字段保留供装配两处消费（身份行 + 名册行），删除/重命名归 todo 8。
      role: roleLabelOfAgentKey(agentRow?.agentKey ?? null),
      prompt: agentRow?.prompt ?? null,
      persona: agentRow?.persona ?? null,
      agentKey: agentRow?.agentKey ?? null,
    };
    let teamMemberRows: any[] = [];
    try {
      teamMemberRows =
        (await (this.prisma as any).teamMember.findMany({
          where: { teamId },
          include: {
            agent: { select: { id: true, name: true, agentKey: true } },
            // 角色绑定来源（todo 5）：TeamMember.roleId → AgentRole.rolePrompt。
            // 注意 roleId 在 TeamMember 上，不在 agent 行；名册行的标签 key 由
            // agent.agentKey 派生（todo 10，不再读已删除的 agent.role 列）。
            // 2026-09-21 role-owned capability model：同一行还带出 key/capabilities，
            // 作为目标成员的工具屏蔽输入——一次查询两用。
            role: {
              select: {
                id: true,
                key: true,
                capabilities: true,
                rolePrompt: true,
                // 纪律固定提示（user 消息级周期注入）：与 rolePrompt 同一次查询带出。
                disciplineRules: true,
              },
            },
            // 成员级性格/专属提示词（成员是平台级实例，persona/prompt 已从 Agent 迁到
            // Member）：与 role 同一次查询带出，供系统提示装配使用。memberId 为空的历史
            // 席位 → member 为 null，装配处降级为空（不阻断分派）。
            member: {
              select: { persona: true, prompt: true, promptMode: true },
            },
          },
        })) ?? [];
    } catch (lookupErr: unknown) {
      this.logger.warn(
        `团队 ${teamId} 成员查询失败，按空名册继续: ${this.describeError(lookupErr)}`,
      );
      teamMemberRows = [];
    }
    const team: TeamMemberInfo[] = teamMemberRows.map((tm: any) => ({
      id: tm.agent.id,
      name: tm.agent.name,
      role: roleLabelOfAgentKey(tm.agent.agentKey ?? null),
      instanceId: tm.id,
      alias: tm.alias,
      seq: tm.seq,
    }));
    const teamLookup = await (this.prisma as any).team.findUnique({
      where: { id: teamId },
      select: { mainAgentMemberId: true },
    });
    const mainAgentMemberId: string | null =
      teamLookup?.mainAgentMemberId ?? null;
    // 主门与 task_create 团队维度门一致：session 团队成员 == team.mainAgentMemberId
    const isMainAgent =
      mainAgentMemberId !== null && teamMemberId === mainAgentMemberId;
    // 目标席位行（一次查找复用）：别名 + 岗位权威（role）+ 成员级性格/提示词（member）。
    // teamMemberId 可能为空（历史/未绑实例）→ selfSeat 为 undefined，各消费点降级。
    const selfSeat: any = teamMemberRows.find(
      (m: any) => m.id === teamMemberId,
    );
    const selfAlias = selfSeat?.alias ?? null;
    // 目标成员的岗位权威（与上方名册同一行，一次查找三用）：岗位职责段（rolePrompt）+
    // 能力矩阵（capabilities，驱动工具屏蔽）+ 常量回退键（key）。成员行缺失/未绑角色
    // → null ⇒ 回退 `agentKey` 常量派生，绝不阻断分派。
    const selfRoleRow: {
      id?: string | null;
      key?: string | null;
      capabilities?: Record<string, boolean> | null;
      rolePrompt?: string | null;
      disciplineRules?: unknown;
    } | null = selfSeat?.role ?? null;
    const selfRoleAuthority: MemberRoleAuthority | null = selfRoleRow
      ? {
          id: selfRoleRow.id ?? null,
          key: selfRoleRow.key ?? null,
          capabilities: selfRoleRow.capabilities ?? null,
        }
      : null;
    // 注入模式不重复登记：在飞登记由原执行持有（保护「注入失败不释放原登记」语义）。
    if (!injectFlight) {
      this.registerExecution(workerId, scope, teamMemberId);
    }
    // 注入模式跳过 stale 行清扫：在飞执行可能正在同频道流式写入 processing 行，
    // 清扫会把在途消息行标 failed/删除，并误失效在飞 delta 的组装缓存。
    const cleanupChannel = injectFlight
      ? null
      : await this.resolveTeamChannel(teamId, teamMemberId);
    if (cleanupChannel) {
      const staleRows = await this.prisma.message.findMany({
        where: {
          channelId: cleanupChannel.id,
          senderType: SENDER_TYPE.agent,
          senderId: target.agentId,
          status: MESSAGE_STATUS.processing,
        },
        select: { id: true, content: true },
      });
      const staleIds = staleRows.map((r) => r.id);
      if (staleIds.length > 0) {
        // 空行（无可渲染内容：只剩 step-start/step-finish 等）直接删——
        // 标 failed 会在 UI 上留下空消息；有内容的才保留为 failed 供回看。
        const emptyIds = staleRows
          .filter(
            (r) =>
              !hasRenderableContent(
                (r.content as { parts?: unknown })?.parts,
              ) &&
              !((r.content as { text?: unknown })?.text ?? '')
                .toString()
                .trim(),
          )
          .map((r) => r.id);
        const failedIds = staleIds.filter((id) => !emptyIds.includes(id));
        if (emptyIds.length > 0) {
          await this.prisma.message.deleteMany({
            where: { id: { in: emptyIds } },
          });
        }
        if (failedIds.length > 0) {
          await this.prisma.message.updateMany({
            where: { id: { in: failedIds } },
            data: { status: MESSAGE_STATUS.failed },
          });
        }
      }
      // 分派即失效该流式键的组装态缓存（ingress assemblingMessages）：上面的清扫可能已把
      // 上一轮残留 processing 行标 failed / 删除，缓存项若残留，重试轮首 delta 会命中它
      // 并对已 failed/已删除的消息行 message.update（D1 同型——worker 崩溃/静默 watchdog
      // 判死路径无 agent.status{error} 回流，ingress 自身的 task.completed / agent.status
      // 失效都覆盖不到，这是唯一可达的第三条终态路径）。无残留时同键 delete 是幂等空操作；
      // 竞态下的多退一次仅让在途 delta 回读 DB 重新定位，不影响正确性。键口径同
      // worker-event.ingress.ts 的 `<目标频道>|<agentId>` 定位键（resolveDeltaStreamKey 同源）。
      this.ingress.invalidateDeltaStream(cleanupChannel.id, target.agentId);
    }
    const attachmentRef = await this.resolveMessageAttachments(
      request.messageId,
    );
    // 纪律固定提示（user 消息级周期注入）：只认真·用户消息（isUserMessage），
    // Agent 互派/唤醒/催办既不计数也不注入。岗位未绑/未配置/关闭（every=0）时全不动作。
    // 计数键 = 席位 × 岗位，避免同席位换岗后沿用旧计数；进程内计数，重启归零可接受。
    const disciplineRules = parseDisciplineRules(selfRoleRow?.disciplineRules);
    const disciplineKey = `${teamMemberId}|${selfRoleRow?.id ?? agentIdentity.id}`;
    let promptForExec = prompt;
    if (request.isUserMessage === true && disciplineRules.length > 0) {
      // 每条独立计数（键含条目序号）：重排条目会换计数，进程内计数重启归零，
      // 最坏情况是多注入或少注入一次，不影响正确性。
      const reminders: string[] = [];
      disciplineRules.forEach((rule, index) => {
        if (!Number.isFinite(rule.every) || rule.every <= 0) {
          return;
        }
        const counterKey = `${disciplineKey}|${index}`;
        const nextCount = (this.disciplineCounters.get(counterKey) ?? 0) + 1;
        this.disciplineCounters.set(counterKey, nextCount);
        if (shouldInjectDiscipline(rule.prompt, rule.every, nextCount)) {
          reminders.push(`${DISCIPLINE_REMINDER_HEADER}${rule.prompt}`);
        }
      });
      if (reminders.length > 0) {
        // 注入说明只随 execute 载荷下发并前置到用户消息（对抗长会话遗忘）；
        // 消息回写仍用不带说明的 prompt ⇒ 群聊不可见，口径同 IN_FLIGHT_INJECT_NOTICE。
        promptForExec = `${reminders.join('\n\n')}\n\n${promptForExec}`;
      }
    }
    // 注入模式在执行提示词首行前置机内说明；消息回写仍用不带说明的 prompt
    //（注入说明只随 execute 载荷下发，见 IN_FLIGHT_INJECT_NOTICE 注释）。
    promptForExec = injectFlight
      ? `${IN_FLIGHT_INJECT_NOTICE}\n\n${promptForExec}`
      : promptForExec;
    const finalPrompt = attachmentRef
      ? `${promptForExec}\n\n${attachmentRef.pointer}`
      : promptForExec;
    const memoryIndex = taskIdForPrompt
      ? await this.buildTeamMemoryIndex(teamId, {
          isMainAgent,
          roleId: selfRoleAuthority?.id ?? null,
        })
      : null;
    // 策略解析一次、两用（agent-role-decommission todo 2；2026-09-21 role-owned）：岗位
    // 绑定策略 → correction 边界段；tools → 记忆/产出物段屏蔽（`resolvedTools`）。两条
    // 推导共享同一次解析，不重复查；未绑岗位/解析失败 → 常量回退，不阻断分派。
    const { correction, tools: resolvedTools } =
      await this.resolveBoundaryAndTools(agentIdentity, selfRoleAuthority);
    // 会话迁移一次性提示：迁移成功后的下一次分派通知 agent 执行节点已变更。
    // fail-open：查询失败/未注入服务 → 不注入提示、不阻断本轮分派。
    let pendingNotice: {
      migrationId: string;
      oldWorkerId: string;
      newWorkerId: string;
    } | null = null;
    try {
      pendingNotice =
        (await this.sessionMigration?.getPendingNotice?.(sessionId)) ?? null;
    } catch (err) {
      this.logger.warn(
        `[worker-migrate] 查询迁移提示失败 session=${sessionId}: ${this.describeError(err)}`,
      );
    }
    const systemOpts: BuildSystemInstructionsOptions = {
      isMainAgent,
      mainAgentMemberId,
      team,
      selfInstanceId: teamMemberId,
      // 平台成员 id（席位 → 成员）：注入身份行，供 agent 调 MCP 工具时使用
      selfMemberId: seatRow?.memberId ?? null,
      // 平台会话 id：注入身份行，供 agent 以 selfSessionId 传回（精确反查身份）
      selfSessionId: sessionId,
      selfAlias,
      persistentWorkDir: teamWorkDir,
      // P0：企微系统段默认不注入，仅触发正文含 [WeCom:] 标记时注入。
      isWecomChannel: request.text.includes('[WeCom:'),
      // vteam 平台私聊：不注入「结论发群聊」引导（外部渠道不算，它们的消息在群里）
      isDirectMessage: request.isDirectMessage === true,
      // P1：issue 完整版仅 product/tester/developer 注入，其余角色只收 GLOBAL 一句版。
      // todo 10：判据改由 agentKey 提供（模板行 agentKey === role ⇒ 结果不变；
      // 自定义 agentKey 为小写 ASCII，永不命中中文子串检查 ⇒ 仍 false，与旧 null 一致）。
      issueDetail: roleNeedsIssueDetail(agentIdentity.agentKey),
      // 记忆/产出物段屏蔽：由已解析策略 tools 驱动（与上方 correction 同一次解析）。
      resolvedTools,
      // 岗位职责段来源（todo 5）：TeamMember.roleId → AgentRole.rolePrompt（selfRoleRow
      // 与岗位策略解析同一次查询）。行缺失/未绑角色/rolePrompt 空 → null（不注入
      // 【岗位职责】，不抛错）。agent.role 是标签 key，不是此段来源。
      rolePrompt: selfRoleRow?.rolePrompt ?? null,
      // 成员级性格/专属提示词（members.*）：与 role 同一次成员查询带回。席位未绑成员
      // （memberId 为空的历史数据）→ member 为 null ⇒ 三项全传 null，装配处回退
      // Agent 维度（persona）且不注入【成员专属要求】，绝不阻断分派。
      memberPrompt: selfSeat?.member?.prompt ?? null,
      memberPromptMode: selfSeat?.member?.promptMode ?? null,
      // 会话迁移成功后的首轮分派注入一次性【执行节点变更】提示（无则 null）。
      ...(pendingNotice
        ? {
            workerMigrationNotice: {
              oldWorkerId: pendingNotice.oldWorkerId,
              newWorkerId: pendingNotice.newWorkerId,
            },
          }
        : {}),
      // Todo 9：平台内部派发（记忆整理）→ 团队直聊时不注入【团队接待】人格段。
      internal: request.internal === true,
    };

    // 5. 创建会话（未创建/占位时）→ 第二次 bind 写入真实 instanceRef
    if (!opencodeSessionId) {
      try {
        // P6：agentKey 供 preset 身份解析（提前单独查询：下方 agentIdentity 构建时
        // 才查 agentRow，但 createSession 必须早于它）
        const presetAgentKey = await this.prisma.agent
          .findUnique({
            where: { id: target.agentId },
            select: { agentKey: true },
          })
          .then((row) => row?.agentKey ?? null)
          .catch(() => null);
        // P6：建会话时一并下发 **agent 身份**（= 该会话扮演哪个角色）。
        // 为什么必须在这里：dsh 的 agent-preset 绑定要求首 turn 之前完成（之后锁定）；
        // 角色提示词（system）在 execute 时才构建，故此处只传身份，
        // 完整提示词由 worker 在首次 sendMessage 时经 persona 通道补上。
        // 建会话时**一并下发完整角色提示词**：dsh 的 persona 走进程 env，
        // 必须在运行时启动前就位；否则执行中途切换 persona 会重启运行时
        // ⇒ 事件订阅失效 ⇒ 终态丢失 ⇒ 消息永久 processing（实测踩到）。
        // 能在此构建是因为已把 createSession 移到 agentIdentity/systemOpts 之后。
        const created = await this.workerClient.createSession(
          worker,
          model,
          this.resolveAgentPresetId(target.agentId, presetAgentKey),
          buildSystemInstructions(agentIdentity, systemOpts),
        );
        opencodeSessionId = created.sessionId;
        await this.sessionLifecycle.bindSessionToWorker(
          sessionId,
          workerId,
          opencodeSessionId,
        );
      } catch (err) {
        void err; // 故意忽略：降级路径，错误原因不改变语义
        await this.sessionLifecycle
          .unbindSession(sessionId)
          .catch((rbErr: unknown) =>
            this.logger.error(`回滚绑定失败: ${this.describeError(rbErr)}`),
          );
        this.unregisterExecution(workerId, scope, teamMemberId);
        throw err;
      }
    }
    if (taskIdForPrompt) {
      if (memoryIndex) {
        systemOpts.memoryIndex = memoryIndex;
      }
    } else {
      systemOpts.teamMode = true;
      systemOpts.taskId = '';
    }
    // 执行 agent：目标 Agent 行经 resolvePolicyAgentCandidate 映射出 `vteam-<agentKey>`
    // （todo 10 起只认 agentKey，非法/缺席 → 无候选），且受 worker 能力位门控；
    // 无候选 → 省略 agent 键，由引擎默认。
    // 是否"计划模式"是所绑定 agent 自身的属性：用户要用计划 agent 就直接绑定计划 agent，
    // 平台不代选、也不注入计划指令。
    //
    // ⚠️ **能力位门在「陈旧」时也放行**（批次 D-2）：worker 本轮没刷新 `/agent-policies`
    // 时，受管 agent 块按批次 D-1 **保留在 worker 本地**（内容未改写）⇒ 点名该 agent
    // 仍会落到角色的 `permissions[]` 上（**上次已知**的那一套）⇒ 权限既不收窄也不放大。
    // 批次 D-2 之前这里会**丢掉 agent 名** ⇒ opencode 退回**引擎默认 agent** ⇒ 角色权限
    // 对该轮**不生效** ⇒ 权限**放大**（平台声明 ≠ 运行时行为）。因此陈旧时必须点名。
    const policyCandidateAgent: string | null =
      resolvePolicyAgentCandidate(agentIdentity);
    const policyCandidateSupported =
      policyCandidateAgent !== null &&
      workerSupportsAgentPolicies(worker, policyCandidateAgent);
    const resolvedAgentName: string | null = policyCandidateSupported
      ? policyCandidateAgent
      : null;
    // 陈旧留痕（批次 D-3）：本次点名靠的是**上次已知**的权限集，不是本轮的——运维必须
    // 看得出"这一轮跑的是陈旧权限集"。
    if (
      resolvedAgentName !== null &&
      policyCandidateSupported &&
      workerAgentPoliciesStale(worker)
    ) {
      this.logger.warn(
        `worker=${workerId} 的 agent 策略**陈旧**（本轮未刷新 /agent-policies，受管块保留在本地）` +
          `→ 仍点名 ${resolvedAgentName}：该轮跑在**上次已知**的角色权限集上（既未收窄也未放大），` +
          '但可能已过期，请确认控制面可达。',
      );
    }
    // 职责边界段不再逐轮注入：越界时由 worker guard 的 deny 模板就地返回边界与转交目标，
    // 省出每轮 prompt 预算（2026-12 提示词精简）。
    try {
      // 平台配置：会话长期不活跃 → 下一次发消息前主动压缩（决策见
      // docs/agent-platform/context-compaction-idle.md）。读配置失败一律
      // fail-open（不下发压缩策略），绝不阻断本轮派发。
      let compactIfStale:
        | {
            idleDays: number;
            minContextTokens: number;
            awaitMs: number;
            timeoutMs: number;
          }
        | undefined;
      if (this.platformConfig && !injectFlight) {
        try {
          const cfg = await this.platformConfig.getSessionCompactConfig();
          if (cfg.enabled) {
            compactIfStale = {
              idleDays: cfg.idleDays,
              minContextTokens: cfg.minContextTokens,
              awaitMs: cfg.awaitMs,
              timeoutMs: cfg.timeoutMs,
            };
          }
        } catch (err) {
          this.logger.warn(
            `[compact] 平台配置读取失败，本轮不压缩: ${this.describeError(err)}`,
          );
        }
      }
      await this.workerClient.execute(worker, {
        prompt: [{ type: 'text', text: finalPrompt }],
        model,
        directory: teamWorkDir,
        taskId: request.taskContext?.taskId ?? '',
        agentId: target.agentId,
        channelId: request.channelId,
        sessionId: opencodeSessionId,
        // 注入模式：worker 侧仅追加 prompt 到在飞会话，不建跟踪/不出终态事件。
        ...(injectFlight ? { inFlight: true } : {}),
        ...(resolvedAgentName ? { agent: resolvedAgentName } : {}),
        ...(attachmentRef ? { attachments: attachmentRef.attachments } : {}),
        ...(compactIfStale ? { compactIfStale } : {}),
        system: buildSystemInstructions(agentIdentity, systemOpts),
      });
      // execute 已受理：标记一次性节点变更提示已下发（失败仅告警，不阻断分派）。
      if (pendingNotice) {
        try {
          await this.sessionMigration?.markNoticeDelivered?.(
            pendingNotice.migrationId,
          );
        } catch (err) {
          this.logger.warn(
            `[worker-migrate] 标记迁移提示已下发失败 migration=${pendingNotice.migrationId}: ${this.describeError(err)}`,
          );
        }
      }
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      if (injectFlight) {
        // 注入失败仅告警，不注销原执行的在飞登记（守卫/防冒充语义依赖该登记）；
        // 错误仍向上抛，由 dispatch() 统一 emitError + 广播 agent.error。
        this.logger.warn(
          `在飞注入失败 member=${teamMemberId}（worker=${workerId} session=${opencodeSessionId}），保留在飞登记: ${this.describeError(err)}`,
        );
      } else {
        this.unregisterExecution(workerId, scope, teamMemberId);
      }
      throw err;
    }
    // 注入模式跳过快照/回流幂等/watchdog 归账： 在飞的原执行本身持有这些归属
    // （哨兵不重复挂号、终态由原执行统一收口）。
    if (!injectFlight) {
      // is_7：execute 202 受理后暂存原始分派快照（恢复重放用；wake 重放文本不覆盖）。
      this.saveDispatchSnapshot({
        text: request.text,
        messageId: request.messageId,
        channelId: request.channelId,
        taskId: request.taskContext?.taskId ?? '',
        teamId,
        teamMemberId,
        agentId: target.agentId,
        createdAt: Date.now(),
      });
      this.snapshotSessionIndex.set(
        sessionId,
        dispatchSnapshotKey(teamId, teamMemberId),
      );

      this.completedSessions.delete(sessionId);
      this.failedSessions.delete(sessionId);
      // 用户/其他成员的新一轮派发 = 新一轮故障预算（wake 自身不清，否则自动继续
      // 的计数会被它自己的派发重置 → 上限失效 → 死循环）。
      if (request.kind !== 'wake') {
        this.autoContinueAttempts.delete(sessionId);
        // 新一轮（非 wake）派发即取消挂起的自动继续：现场已经有人推进了。
        const pending = this.autoContinueTimers.get(sessionId);
        if (pending) {
          clearTimeout(pending);
          this.autoContinueTimers.delete(sessionId);
        }
      }
      // 新一轮派发：清该会话的异常终止通知去重键（新一轮终止要能再通知一次）
      for (const key of this.terminationNotices) {
        if (key.startsWith(`${sessionId}:`))
          this.terminationNotices.delete(key);
      }
    }

    // 7. loading(operating) + 回流超时 watchdog（team: 作用域 key；注入模式不重复
    // 挂 watchdog，超时归属由在飞原执行持有）
    await this.realtime.broadcast(
      EVENT_TYPES.AGENT_LOADING,
      {
        taskId: scope,
        agentId: target.agentId,
        instanceId: teamMemberId,
        sessionId,
        phase: 'operating',
      },
      { type: 'team', id: teamId } as any,
    );
    this.emitLoading({
      taskId: scope,
      agentId: target.agentId,
      instanceId: teamMemberId,
      sessionId,
      phase: 'operating',
    });
    if (!injectFlight) {
      this.startPendingWatchdog(
        scope,
        target.agentId,
        sessionId,
        workerId,
        teamMemberId,
      );
    }
  }

  // ------------------------------------------------------------------
  // 回流处理（D5：落库 + 广播 + emitFinal 归本类，防双写）
  // ------------------------------------------------------------------

  /**
   * task.completed 回流唯一入口（Todo 7 team-only）：归属门 + 幂等门（F2 C1 双通道
   * 防重）→ 团队唯一实现（handleTeamTaskCompleted 落库 + 广播 + emitFinal）→ 产出物
   * 归档 + wecom 桥接。任务只作归因数据（message.taskId 照写；归档/桥接触发键），
   * 不参与会话/频道定位；回流 scope 统一 team（emitFinal taskId 承载 scope 串兼容前端）。
   */
  async handleTaskCompleted(payload: TaskCompletedPayload): Promise<void> {
    const { taskId, sessionId } = payload;
    // 无归属（无 session/taskId/agentId）→ 不碰 DB 直接跳过
    if (!taskId && !sessionId && !payload.agentId) {
      this.logger.error(
        `task.completed 缺少归属，无法处理：${JSON.stringify(payload)}`,
      );
      return;
    }
    // F2 C1（CRITICAL）：双通道幂等——自持轮询与 ingress task.completed 可能同时到达，
    // 同 sessionId 已落库则跳过；failedSessions 命中（watchdog/轮询已超时）→ 迟到回流
    // 跳过落库仅记日志（防用户同时见错误+消息，MINOR）。
    if (sessionId) {
      if (this.completedSessions.has(sessionId)) {
        this.logger.debug(`session ${sessionId} 已落库，跳过重复回流`);
        return;
      }
      if (this.failedSessions.has(sessionId)) {
        this.logger.warn(`session ${sessionId} 已超时失败，迟到回流跳过落库`);
        return;
      }
      // 本轮完成：唤醒重试计数复零（下一轮 dispatch 重新开始计算）。
      this.silentWakeAttempts.delete(sessionId);
      // 本轮成功 → 「同一引擎会话连续失败」计数归零：该计数只用于识别**一直失败**
      // 的坏会话（DSH 探活不体现 404），偶发失败不该累积成重启理由。
      void this.clearConsecutiveFailures(sessionId);
      // 成功即清「自动继续」计数：下一轮故障重新获得完整的自愈预算。
      this.autoContinueAttempts.delete(sessionId);
    }
    // 团队唯一路径：落库 + 广播 + emitFinal（无 task/team 双实现）
    let settled: Awaited<ReturnType<typeof this.handleTeamTaskCompleted>>;
    try {
      settled = await this.handleTeamTaskCompleted(payload);
    } catch (err) {
      await this.finishTurnAndDrain(sessionId, SESSION_TURN_STATUS.failed, {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    // P3：本轮收口 → 若有 pending 轮次，继续 drain（每会话至多一轮在飞）。
    await this.finishTurnAndDrain(sessionId, SESSION_TURN_STATUS.done);
    if (sessionId) {
      this.clearDispatchSnapshotBySession(sessionId);
    }
    const agentId = settled.agentId;
    const text = settled.text;

    // （落库 + 广播 + emitFinal 已由上游 handleTeamTaskCompleted 完成；以下仅产出物归档）
    //
    // 2026-09-30：此处原有的「wecom bridge 兜底镜像」整块移除（631 行）。它把**任何**
    // agent 文本消息镜像到该任务最后一条企微消息，判据只有「任务里有 taskId + 绑定了
    // 企微通道 + 群里存在过 external 消息」——**与本轮是否由企微触发无关**。后果：定时
    // 任务/巡检唤醒产生的结论也会推给企微用户（用户没发过消息却持续收到推送）。
    //
    // 现在企微回复**只**经 `vteam_wecom_reply`（唯一回流入企微入口）。代价：模型漏调
    // 该工具时企微用户收不到回复（无兜底）——这是为「不该发的绝不发」付出的取舍。

    // 5. 产出物归档（声明非法时 onArtifactSubmitted 返回 invalid 不抛错，12 篇 §3.1）
    // P3：合并 worker 显式上送（payload.artifacts）与 server 从回复文本提取
    // （extractArtifacts）的声明——方案 A 下 worker 完成事件不带 artifacts 字段，
    // 归档依赖 text 提取（F3 MAJOR-2 poll 路径逻辑，切方案 A 后曾丢失）。
    //
    // **作者归属**（补 PR #66 遗留）：内联声明这条归档路径此前恒写 author_agent_id=NULL
    // ⇒ 协调度指标 pm_artifact_count 对这一整块产出物失明。解析不到作者 ⇒ null
    // （人工/系统归档的诚实值），**绝不**因此拒绝归档。
    const authorAgentId = await this.resolveArtifactAuthorAgentId({
      teamId: settled.teamId,
      teamMemberId: settled.teamMemberId,
      agentId: settled.agentId,
    });
    const mergedArtifacts = this.mergeArtifactDeclarations([
      ...(Array.isArray(payload.artifacts) ? payload.artifacts : []),
      ...extractArtifacts(text),
    ]);
    // 归档收集 fileRef → 落盘 URL 映射（群聊转发附件用）：worker fileRef（容器路径）
    // 与 group_post.fileRef 一致时，群聊消息可挂该文件的下载附件
    const archivedFileUrls = new Map<string, { url: string; name: string }>();
    for (const raw of mergedArtifacts) {
      const art = (raw ?? {}) as Record<string, unknown>;
      try {
        const result = await this.artifactsService.onArtifactSubmitted(
          {
            taskId,
            type: String(art.type ?? ''),
            title: String(art.title ?? ''),
            content: String(art.content ?? ''),
            ...(art.fileRef !== undefined
              ? { fileRef: String(art.fileRef) }
              : {}),
          },
          { authorAgentId },
        );
        if (result.status === 'invalid') {
          this.logger.warn(
            `agent ${agentId} 产出物声明非法（${result.reason}）：${JSON.stringify(art)}`,
          );
        } else {
          // 归档成功（archived/duplicate 均带 artifact）→ 广播 artifact.submitted
          // （scope=task，前端任务页产出物列表实时刷新，不再依赖手动刷新页面）
          if (result.artifact && typeof result.artifact === 'object') {
            const archived = result.artifact as Record<string, unknown>;
            await this.realtime.broadcast(
              EVENT_TYPES.ARTIFACT_SUBMITTED,
              {
                taskId,
                artifactId: String(archived.id ?? ''),
                version: archived.currentVersion ?? null,
                type: String(art.type ?? ''),
                title: String(art.title ?? ''),
                agentId,
              },
              { type: 'task', id: taskId },
            );
          }
          if (
            result.artifact &&
            typeof result.artifact === 'object' &&
            typeof art.fileRef === 'string' &&
            art.fileRef &&
            (result.artifact as Record<string, unknown>).fileUrl
          ) {
            const fileUrl = String(
              (result.artifact as Record<string, unknown>).fileUrl,
            );
            archivedFileUrls.set(art.fileRef, {
              url: fileUrl,
              name:
                fileUrl.split(/[\\/]/).pop() ??
                String(
                  (result.artifact as Record<string, unknown>).title ?? '附件',
                ),
            });
          }
        }
      } catch (err) {
        void err; // 故意忽略：降级路径，错误原因不改变语义
        this.logger.error(
          `agent ${agentId} 产出物归档失败: ${this.describeError(err)}`,
          (err as Error).stack,
        );
      }
    }
    // 群聊回复只经 MCP group_post 工具直发（工具 handler 已落库群聊并广播）——
    // 不再做任何兜底转发（文本声明/群聊触发兜底转发完整回复均移除）：私聊正文
    // 独白留在 private 会话频道，群聊不展示私聊内容（曾致群聊每人 3 条）。
  }

  /**
   * 产出物作者 Agent id 解析（内联产出物声明的完成回流路径）。
   *
   * `artifact_versions.author_agent_id` 是 **Agent 外键**（schema.prisma
   * `author Agent? @relation("ArtifactAuthor")`），故只能写模板 Agent id（a_ 前缀），
   * 成员实例 id（tmm_ 前缀）会撞 FK。口径与 PR #66 的 submit_artifact 路径一致：
   * **成员实例 id → team_members 行 → agent_id**（该列是执行该成员的模板 Agent）。
   *
   * 解析顺序（任一步命中即返回，值必然满足 Agent 外键）：
   * 1. team_members 按成员实例 id 查 → agent_id（成员行存在 ⇒ 外键必然有效）；
   * 2. team_members 按 agentId 查（成员实例 id 缺失时的兜底）→ agent_id；
   * 3. agents 按 agentId 查存在性（非团队成员的主 Agent 等）→ agentId 本身。
   *
   * 查不到 ⇒ null（人工/系统归档的诚实值）。**绝不抛错**：缺作者不能把一次正常的
   * 产出物归档搞失败（落库失败 = 交付物丢失，比缺作者严重得多）。
   */
  private async resolveArtifactAuthorAgentId(args: {
    teamId: string | null;
    teamMemberId: string | null;
    agentId: string | null;
  }): Promise<string | null> {
    const teamMember = (this.prisma as any).teamMember;
    try {
      if (args.teamMemberId && teamMember?.findUnique) {
        const member = await teamMember.findUnique({
          where: { id: args.teamMemberId },
          select: { agentId: true },
        });
        if (member?.agentId) return member.agentId;
      }
      if (args.agentId && teamMember?.findFirst) {
        const member = await teamMember.findFirst({
          where: {
            agentId: args.agentId,
            ...(args.teamId ? { teamId: args.teamId } : {}),
          },
          select: { agentId: true },
        });
        if (member?.agentId) return member.agentId;
      }
      if (args.agentId) {
        const agent = await (this.prisma as any).agent?.findUnique?.({
          where: { id: args.agentId },
          select: { id: true },
        });
        if (agent?.id) return agent.id;
      }
      return null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `产出物作者解析失败（降级为 NULL，不影响归档）agent=${args.agentId ?? '-'} member=${args.teamMemberId ?? '-'}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /**
   * 会话是否存在待用户填写的 `secret_input` question（secret_command 工具阻塞等待）。
   * 消息行自身不带该信息，而 web 的工具卡 awaiting-input 态正是由它派生的，
   * 故终态清扫前须查一次；查询失败按「可能有待填」保守处理。
   */
  private async hasPendingSecretInput(refs: {
    agentId: string;
    sessionId?: string | null;
    taskId?: string | null;
  }): Promise<boolean> {
    const where: Record<string, unknown> = {
      agentId: refs.agentId,
      kind: AGENT_QUESTION_KINDS.SECRET_INPUT,
      status: AGENT_QUESTION_STATUS.PENDING,
    };
    if (refs.sessionId) where.sessionId = refs.sessionId;
    if (refs.taskId) where.taskId = refs.taskId;
    try {
      const row = await this.prisma.agentQuestion.findFirst({
        where,
        select: { id: true },
      });
      return row !== null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      // 查询失败按「可能有待填」处理：宁可多留一条 running 的 secret_command 卡
      // （question 收敛后卡片自然回落），也不能把用户正在填的输入的卡删掉。
      this.logger.warn(
        `agent ${refs.agentId} 终态化查 pending secret_input 失败（保守按有待填处理，不清扫 secret_command 卡）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return true;
    }
  }

  /**
   * 终态新建 sent 消息：内容无可渲染（空正文 + 仅 step-start 等噪声 part）→ 返回 null，
   * 调用方跳过落库，避免 UI 空消息；可渲染才建行。
   */
  private async createFinalMessageIfRenderable(
    channel: { id: string },
    args: {
      taskId: string | null;
      agentId: string;
      teamMemberId: string;
      finalContent: Prisma.InputJsonValue;
    },
  ): Promise<MessageRow | null> {
    const content = args.finalContent as unknown as {
      text?: unknown;
      parts?: unknown;
    };
    const textEmpty = !String(content.text ?? '').trim();
    if (textEmpty && !hasRenderableContent(content.parts)) {
      return null;
    }
    return this.prisma.message.create({
      data: {
        id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
        channelId: channel.id,
        taskId: args.taskId,
        senderType: SENDER_TYPE.agent,
        senderId: args.agentId,
        senderInstanceId: args.teamMemberId,
        content: args.finalContent,
        mentions: null,
        status: MESSAGE_STATUS.sent,
      } as any,
    });
  }

  /**
   * task.completed 回流团队唯一实现（Todo 7）：团队归属解析 → 频道定位 →
   * 落库（senderType=agent）→ 广播 chat.message.new + emitFinal。
   * - 归属解析 team-only：sessionId → 团队会话直查 (teamId, teamMemberId)；
   *   无 session 时经任务归属反查团队 + agent 反查成员（兜底不断流）；
   *   任务只作归因数据（message.taskId 照写），不参与会话/频道定位。
   * - 执行注销/watchdog/事件键走 `team:<teamId>` 作用域；emitFinal taskId 承载
   *   scope 串兼容前端。产出物归档由调用方按归因 taskId 执行（Artifact 需 taskId）。
   */
  private async handleTeamTaskCompleted(
    payload: TaskCompletedPayload,
  ): Promise<{
    teamId: string | null;
    agentId: string | null;
    teamMemberId: string | null;
    text: string;
    displayText: string;
    finalParts: Array<Record<string, unknown>>;
  }> {
    const { taskId, sessionId } = payload;
    let teamId: string | null = null;
    let teamMemberId: string | null = null;
    let agentId: string | null = payload.agentId ?? null;
    if (sessionId) {
      /**
       * `payload.sessionId` 是 **opencode 会话 id（ses_ 前缀）**，不是平台主键
       * （见 worker-event.ingress.ts 的 payload 语义说明）。此前只按平台主键
       * `findUnique({ where: { id: sessionId } })` 查 —— ses_ id 永远查不到，
       * 于是落到下面「按 (teamId, agentId) 找第一个席位」的兜底。
       *
       * 多席位同 agent 时该兜底会**瞎猜**：线上 tm_0000000009 有两个
       * `a_project_manager` 席位（项目经理-1 / 平台管理），findFirst 按
       * created_at 命中项目经理-1 ⇒ 「在平台管理私聊发的消息，回复写进了
       * 项目经理-1 的会话」（2026-11-16 用户实测）。
       *
       * 修复：先按平台主键查（兼容直接传 s_ 的调用方），查不到再按
       * `instanceRef`（opencode 会话 id）反查 —— 这条才是生产主路径。
       */
      let session = await (this.prisma as any).session.findUnique({
        where: { id: sessionId },
        select: { agentId: true, teamId: true, teamMemberId: true },
      });
      if (!session) {
        session = await (this.prisma as any).session.findFirst({
          where: { instanceRef: sessionId },
          select: { agentId: true, teamId: true, teamMemberId: true },
        });
      }
      agentId = agentId ?? session?.agentId ?? null;
      teamId = session?.teamId ?? null;
      teamMemberId = session?.teamMemberId ?? null;
    }
    if (!teamId && taskId) {
      const task = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      teamId = task?.teamId ?? null;
    }
    /**
     * **不再按 (teamId, agentId) 猜席位**（2026-11-16 用户明确要求）。
     *
     * 旧兜底在同 agent 多席位时用 `findFirst` 取第一个 —— 线上因此把「平台管理」私聊的
     * 回复写进了「项目经理-1」的会话（两者都是 a_project_manager）。**不确定的归属宁可
     * 报错**，也不要静默写错人的会话：写错比不写更难发现，且会污染别人的对话历史。
     *
     * 归属只能来自**确定性来源**：平台主键 → instanceRef 反查 → 上面的任务归属反查团队。
     * 都拿不到 teamMemberId ⇒ 直接 error 终止（不落库、不广播）。
     */
    const text = payload.text ?? '';
    const unsettled = {
      teamId,
      agentId,
      teamMemberId,
      text,
      displayText: text,
      finalParts: [] as Array<Record<string, unknown>>,
    };
    if (!teamId || !teamMemberId || !agentId) {
      this.logger.error(
        `team task.completed 无法确定归属（session=${sessionId ?? '-'} team=${teamId ?? '-'} ` +
          `member=${teamMemberId ?? '-'} agent=${agentId ?? '-'}）：sessionId 未命中平台主键/` +
          `instanceRef 反查，且不再按 agent 猜席位 —— 跳过落库（避免写错成员会话）`,
      );
      this.emitError({
        taskId: taskId ?? 'unknown',
        agentId: agentId ?? 'unknown',
        error: '回复回流失败：无法定位目标频道',
      });
      return unsettled;
    }
    const scope = toExecutionScope(null, teamId);
    if (typeof payload.workerId === 'string' && payload.workerId) {
      this.unregisterExecution(payload.workerId, scope, teamMemberId);
    }
    this.clearPendingWatchdog(scope, agentId);
    // 履职收口（v1.0.3 D1）：自然完成即履职终点，结清该成员名下 fan-out 回执
    // → settledHook → drain 重查自动复位主 Agent（失败仅告警，不阻断完成链）。
    await this.settleReceiptsOnDutyEnd(teamId, teamMemberId);
    const channel = await this.resolveTeamChannel(teamId, teamMemberId);
    if (!channel) {
      this.logger.error(
        `team task.completed 无法定位频道（team=${teamId} member=${teamMemberId}），跳过回复落库`,
      );
      this.emitError({
        taskId: scope,
        agentId,
        error: '回复回流失败：无法定位目标频道',
      });
      return unsettled;
    }
    // 用量记账（usage-sink）：归属（teamId/teamMemberId/agentId）与频道此刻都已解析
    // 完毕，正是记账所需的全部上下文。刻意放在消息落库**之前**且自带 try/catch：
    // ① 群聊回退分支不建 message 行，但模型确实被调用过，用量照样要记；
    // ② 统计写入的任何失败都只 logger.warn，绝不阻断主链路的 message.create。
    await this.recordModelUsage({
      payload,
      teamId,
      teamMemberId,
      agentId,
      channelId: channel.id,
    });
    // **会话状态收尾（关键）**：本轮成功完成 → session running→created。
    //
    // 此前成功路径不更新 DB 会话状态 ⇒ session 永久停在 running ⇒ 前端成员卡片
    // 「工作中」永不消失（用户截图发现：多个角色显示工作中，但消息全部 sent、
    // 没有任何 processing 行）。
    // 用独立 try/catch 包住：状态清理失败不阻断消息落库主链。
    if (sessionId) {
      try {
        await this.prisma.session.updateMany({
          where: { id: sessionId, status: 'running' },
          data: { status: 'created', lastActivityAt: new Date() },
        });
      } catch (cleanupErr) {
        this.logger.warn(
          `[dispatcher] 完成后会话状态清理失败 session=${sessionId}: ${this.describeError(cleanupErr)}`,
        );
      }
    }
    // 群聊回退（team_group）时正文独白不落群聊（结论经 group_post 工具直发），
    // 仅幂等标记 + emitFinal 收尾
    if (channel.type === CHANNEL_TYPE.team_group) {
      if (sessionId) {
        this.completedSessions.add(sessionId);
      }
      this.emitFinal({ taskId: scope, agentId, messageId: '', text });
      return unsettled;
    }
    // 私聊独白落库：group_post 声明剥离（协议标签不入独白）；parts 全量保留
    // （reasoning/tool 前端折叠展示）；流式 processing 消息终态化为 sent 防双消息
    const rawParts = Array.isArray(payload.parts) ? payload.parts : [];
    // 终态注入提示防护：worker 可能把服务端注入的整段用户提示当正文 part 回送，
    // 终态落库前剔除，避免 processing 行被收敛成带注入块的 sent 行。
    const finalParts = stripInjectedPromptParts(rawParts);
    const groupPost = extractGroupPost(text);
    const displayText =
      groupPost !== null ? stripGroupPostDeclarations(text) : text;
    const finalContent = {
      text: displayText,
      parts: finalParts,
    } as Prisma.InputJsonValue;
    try {
      const processingRow = await this.prisma.message.findFirst({
        where: {
          channelId: channel.id,
          senderType: SENDER_TYPE.agent,
          senderId: agentId,
          status: MESSAGE_STATUS.processing,
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      const message = processingRow
        ? await this.prisma.message.update({
            where: { id: processingRow.id },
            data: {
              content: finalContent,
              status: MESSAGE_STATUS.sent,
              taskId: taskId ?? null,
            } as any,
          })
        : await this.createFinalMessageIfRenderable(channel, {
            taskId: taskId ?? null,
            agentId,
            teamMemberId,
            finalContent,
          });
      if (!processingRow && !message) {
        // 终态无任何可渲染内容（无正文、无 reasoning/tool part）→ 不落空 sent 行
        this.logger.log(
          `agent ${agentId} task.completed 内容为空，跳过空消息落库（channel=${channel.id}）`,
        );
        if (sessionId) {
          this.completedSessions.add(sessionId);
        }
        this.emitFinal({ taskId: scope, agentId, messageId: '', text });
        return unsettled;
      }
      if (processingRow) {
        this.logger.log(
          `agent ${agentId} 流式消息终态化 message=${processingRow.id} → sent`,
        );
        // 残留清扫：同频道同 agent 还有其它 processing 行（并发 delta 建行竞态/
        // 部分轮次未收尾）——空行删除，有内容的收敛为 sent（同 content 不改写），
        // 避免它们永远挂在 processing，UI 上表现为「消息开始了但没结束」的空消息。
        // 第三类「只含非终态空 tool 卡」行（输入 {} + 永久 running + 重复的工具卡）
        // 同样删除而非收敛为 sent：收敛后 UI 会长期挂着永远转圈的卡片。
        const residual = await this.prisma.message.findMany({
          where: {
            channelId: channel.id,
            senderType: SENDER_TYPE.agent,
            senderId: agentId,
            status: MESSAGE_STATUS.processing,
            id: { not: processingRow.id },
          },
          select: { id: true, content: true },
        });
        // secret_command 等待用户填写（pending secret_input question）→ 其 running
        // 工具卡实为 awaiting-input，不得清扫（与 web 的派生口径一致）。
        const secretAwaiting = await this.hasPendingSecretInput({
          agentId,
          sessionId,
          taskId,
        });
        const residualEmpty = residual
          .filter(
            (r) =>
              !hasRenderableContent(
                (r.content as { parts?: unknown })?.parts,
              ) &&
              !((r.content as { text?: unknown })?.text ?? '')
                .toString()
                .trim(),
          )
          .map((r) => r.id);
        const residualStaleTool = residual
          .filter(
            (r) =>
              !residualEmpty.includes(r.id) &&
              isStaleToolOnlyContent(r.content, { secretAwaiting }),
          )
          .map((r) => r.id);
        const residualFilled = residual
          .map((r) => r.id)
          .filter(
            (id) =>
              !residualEmpty.includes(id) && !residualStaleTool.includes(id),
          );
        const deletable = [...residualEmpty, ...residualStaleTool];
        if (deletable.length > 0) {
          await this.prisma.message.deleteMany({
            where: { id: { in: deletable } },
          });
          this.logger.log(
            `agent ${agentId} 终态化清扫空 processing 行 ${residualEmpty.length} 条 + 空壳工具卡行 ${residualStaleTool.length} 条`,
          );
        }
        if (residualFilled.length > 0) {
          await this.prisma.message.updateMany({
            where: { id: { in: residualFilled } },
            data: { status: MESSAGE_STATUS.sent },
          });
          this.logger.log(
            `agent ${agentId} 终态化收敛残留 processing 行 ${residualFilled.length} 条 → sent`,
          );
        }
      }
      if (sessionId) {
        this.completedSessions.add(sessionId);
      }
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        { message: this.toMessageDto(message) },
        { type: 'channel', id: channel.id },
      );
      this.emitFinal({
        taskId: scope,
        agentId,
        messageId: message.id,
        text: displayText,
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `agent ${agentId} 回复落库失败: ${this.describeError(err)}`,
        (err as Error).stack,
      );
      this.emitError({
        taskId: scope,
        agentId,
        error: `回复落库失败: ${this.describeError(err)}`,
      });
      return { teamId, agentId, teamMemberId, text, displayText, finalParts };
    }
    return { teamId, agentId, teamMemberId, text, displayText, finalParts };
  }

  /**
   * 用量落库（usage-sink）：把 worker 上报的 tokens/cost **原样**记一行 model_usages。
   *
   * - 不做任何计算：不重算费用（无权威价目表，重算即凭空造口径）、不做聚合（消费侧
   *   的聚合接口负责）；cost 非有限数按「上游未给」记 NULL（NULL=未知，0=免费，语义
   *   不同不可混同）。
   * - 幂等：行主键 = `us_` + sha256(自然键)，同一轮完成重复投递撞主键 P2002 → 记
   *   debug 后忽略（唯一赢家已落库）。这是 DB 唯一约束仲裁，非先查后写。
   * - 失败一律 logger.warn 后返回，调用点（消息落库）不受影响。
   */
  private async recordModelUsage(args: {
    payload: TaskCompletedPayload;
    teamId: string;
    teamMemberId: string;
    agentId: string;
    channelId: string;
  }): Promise<void> {
    // 防御：未接入 modelUsage delegate 的宿主（灰度/裁剪部署）跳过记账，不打断主链路。
    const usageStore = this.prisma.modelUsage;
    if (!usageStore) {
      this.logger.debug(
        '[usage] 本宿主未接入 modelUsage delegate，跳过用量记账',
      );
      return;
    }
    const { payload } = args;
    const sessionId =
      typeof payload.sessionId === 'string' && payload.sessionId
        ? payload.sessionId
        : null;
    const taskId =
      typeof payload.taskId === 'string' && payload.taskId
        ? payload.taskId
        : null;
    const counts = parseUsageTokens(payload.tokens);
    const cost =
      typeof payload.cost === 'number' && Number.isFinite(payload.cost)
        ? payload.cost
        : null;
    const model =
      typeof payload.model === 'string' && payload.model.trim() !== ''
        ? payload.model
        : UNKNOWN_MODEL_KEY;
    const rowId = modelUsageRowId(
      usageCompletionDedupKey({
        sessionId,
        taskId,
        parts: payload.parts,
        tokens: payload.tokens,
        cost: payload.cost,
        text: payload.text,
      }),
    );
    try {
      await usageStore.create({
        data: {
          id: rowId,
          teamId: args.teamId,
          teamMemberId: args.teamMemberId,
          // session_id 列非空：极少数不带 sessionId 的旧回流落空串——为一个软关联维度
          // 丢掉整轮 token/费用（真金白银）比留空值更糟；聚合按成员×模型，不读本列。
          sessionId: sessionId ?? '',
          channelId: args.channelId,
          agentId: args.agentId,
          taskId,
          model,
          ...counts,
          cost,
        },
      });
      this.logger.debug(
        `[usage] 用量已记账 row=${rowId} model=${model} total=${counts.totalTokens} cost=${cost ?? 'null'}`,
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      if (isUniqueConstraintViolation(err)) {
        this.logger.debug(
          `[usage] 同一 completion 重复投递，主键仲裁下已存在，跳过（row=${rowId}）`,
        );
        return;
      }
      this.logger.warn(
        `[usage] 用量落库失败（不影响回复落库）: ${this.describeError(err)}`,
      );
    }
  }

  /** P3：合并多来源产出物声明（worker 上送 + 回复文本提取），按声明形状去重防重复归档。 */
  private mergeArtifactDeclarations(
    candidates: unknown[],
  ): Array<Record<string, unknown>> {
    const seen = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        continue;
      }
      const c = raw as Record<string, unknown>;
      const key = JSON.stringify({
        type: c.type,
        title: c.title,
        fileRef: c.fileRef,
        content: c.content,
      });
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(c);
    }
    return out;
  }

  /**
   * agent.status 回流处理（T9 ingress onAgentStatus 回调触发，Todo10 团队归一）：
   * 仅做 emitLoading/emitError 本地回调通知（对齐 MessageDispatcher 订阅契约，供
   * ChatService onLoading/onError 日志）；SSE 的 agent.loading/agent.error emit 已由
   * T9 ingress 完成（worker-event.ingress.ts handleAgentStatus），此处不重复广播防双写。
   * P4：错误分支额外落库 failed 消息（processing → failed + 错误内容广播）——
   * 修复首字超时/模型错误后消息永久卡 processing、用户无失败反馈的问题。
   * team-only：有 session → 经会话反查 (teamId, teamMemberId)；无 session →
   * 经任务归属 teamId + (teamId, agentId) 成员定位（任务仅归因透传，不参与键）；
   * 维度不全 → 跳过（未知 channel 不抛错）。失败回流唯一走
   * failTeamProcessingMessage → resolveTeamChannel。
   */
  async handleAgentStatus(payload: AgentStatusPayload): Promise<void> {
    const { taskId, agentId, sessionId } = payload;
    let teamId: string | null = null;
    let teamMemberId: string | null = null;
    let resolvedAgentId: string | null = agentId ?? null;
    let emitSessionId: string | null = null;
    if (sessionId) {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { teamId: true, teamMemberId: true, agentId: true },
      });
      teamId = session?.teamId ?? null;
      teamMemberId = session?.teamMemberId ?? null;
      resolvedAgentId = resolvedAgentId ?? session?.agentId ?? null;
      emitSessionId = sessionId;
    } else if (taskId && agentId) {
      const taskRow = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      teamId = (taskRow as any)?.teamId ?? null;
      if (teamId) {
        const member = await (this.prisma as any).teamMember.findFirst({
          where: { teamId, agentId },
          select: { id: true },
        });
        teamMemberId = member?.id ?? null;
      }
    }
    if (!teamId || !teamMemberId || !resolvedAgentId) {
      return;
    }
    const scope = toExecutionScope(null, teamId);
    const isError =
      payload.status === 'error' ||
      (typeof payload.error === 'string' && payload.error.length > 0);
    if (isError) {
      if (emitSessionId) {
        this.failedSessions.add(emitSessionId);
        // 会话健康计数：同一 instanceRef 连续失败 +1（成功轮归零，见 task.completed
        // 回流）。DSH 的坏会话不体现 404，只能靠这个计数判定「会话已坏」才重建；
        // opencode 以探活 404 为准，本计数只是兜底。
        void this.bumpConsecutiveFailures(emitSessionId);
      }
      if (typeof payload.workerId === 'string' && payload.workerId) {
        this.unregisterExecution(payload.workerId, scope, teamMemberId);
      }
      // 履职收口（v1.0.3 D2）：失败即履职终点，结清该成员名下 fan-out 回执
      //（settleReceiptsOnDutyEnd 自吞异常，不阻断失败回放链）。
      await this.settleReceiptsOnDutyEnd(teamId, teamMemberId);
      await this.failTeamProcessingMessage(
        teamId,
        teamMemberId,
        resolvedAgentId,
        payload.error?.trim() || 'agent 处理失败',
      );
      // 失败收口复位：worker 失败路径只上送 session.updated{failed}，而该事件按
      // 「本轮失败 ≠ 会话不可用」设计只写 last_turn_outcome、不改 status；若不在此
      // 复位，sessions.status 会停留在 running（前端黄点/横幅假运行 + 自动继续被
      // 「已有新一轮在跑」误跳过，直到 30min stale converger 才收敛）。
      // 仅 CAS status=running → idle，避免误伤并发新轮次。
      if (emitSessionId) {
        await this.resetSessionStatusAfterFailure(emitSessionId);
      }
      // 异常终止通知（缺陷 5）：worker 上报的失败（v2 durable 事件 session.execution.failed
      // 经事件表映射为 agent.status{error}；权限被拒导致的失败亦走此路）此前只留一个
      // 内部 failed 状态，群聊/任务事件无痕 → 主动落一条带原因与 sessionId 的可见通知。
      if (emitSessionId) {
        await this.publishTerminationNotice({
          sessionId: emitSessionId,
          teamId,
          teamMemberId,
          agentId: resolvedAgentId,
          reason: payload.error?.trim() || 'agent 处理失败',
          reasonType: 'agent_error',
        });
      }
      this.emitError({
        taskId: scope,
        agentId: resolvedAgentId,
        error: payload.error ?? 'agent 处理失败',
      });
      await this.finishTurnAndDrain(emitSessionId, SESSION_TURN_STATUS.failed, {
        error: payload.error ?? 'agent 处理失败',
      });
      // 失败后「自动继续」（用户口径 2026-11-25）：可恢复类失败要与「用户接着说继续」
      // 等价——**往同一个引擎会话再投一条消息**，而不是等人来 @ 导致下一条撞上
      // status=failed（旧实现在那里换新会话 = 记忆清零）。硬错误（额度/鉴权/模型不存在/
      // 明确 4xx）不自动重试，避免连续烧钱，但会话仍保留（revive 走 keep 分支）。
      await this.maybeAutoContinueAfterFailure({
        sessionId: emitSessionId,
        teamId,
        teamMemberId,
        agentId: resolvedAgentId,
        error: payload.error ?? 'agent 处理失败',
        infra: isInfraFailure(payload.error ?? ''),
      });
    } else {
      this.emitLoading({
        taskId: scope,
        agentId: resolvedAgentId,
        sessionId: emitSessionId,
        phase: payload.phase === 'thinking' ? 'thinking' : 'operating',
      });
    }
  }

  /**
   * 失败后自动「继续」（**同一会话**再投一条消息）。
   *
   * 语义对齐用户说「继续」：不换引擎会话、不新建会话、不清上下文，只是再发一条
   * 「上一轮中断了，请接着做」的 prompt。
   *
   * 只对**可恢复**失败自动补发（用户 2026-11-25 决策）：
   * - 可恢复：中断（interrupted/abort）、首字超时、静默、模型忙/限流、上游 5xx/网络；
   * - 不可恢复：额度不足、鉴权失败、模型不存在、参数类 400 —— 重试必然同样失败，
   *   只会连续烧钱 + 刷群，**不自动补发**（会话仍然保留，用户可手动重发）。
   *
   * 次数上限：每个会话每轮（内存键，成功/新派发即清）最多 AUTO_CONTINUE_MAX_ATTEMPTS 次，
   * 防止「一失败就自动重试」变成死循环。任务已终态（completed/archived）不补发。
   * 全部 fire-and-forget：绝不阻塞失败收口，也不向调用方抛错。
   */
  private async maybeAutoContinueAfterFailure(input: {
    sessionId: string;
    teamId: string;
    teamMemberId: string;
    agentId: string;
    error: string;
    infra: boolean;
  }): Promise<void> {
    const { sessionId, teamId, teamMemberId, agentId, error, infra } = input;
    const errorType = inferErrorType(error);
    if (isQuotaError(errorType) || errorType === 'model_not_found') {
      this.logger.warn(
        `会话 ${sessionId} 失败（${errorType}）属不可恢复类，不自动继续：${error}`,
      );
      return;
    }
    // 明确的上游 4xx 参数错误同样不该自动重试（400/422 不是抖动）。注意
    // 「Request path cannot be relayed」这类网关 400 虽被归为 model_error，
    // 但它是**转发链路**问题，重试同一路径大概率仍失败 ⇒ 只保留会话、不自动补发。
    if (/request path cannot be relayed/i.test(error)) {
      this.logger.warn(
        `会话 ${sessionId} 失败属转发链路错误，不自动继续（保留会话待用户复述）：${error}`,
      );
      return;
    }
    const attempts = this.autoContinueAttempts.get(sessionId) ?? 0;
    if (attempts >= AUTO_CONTINUE_MAX_ATTEMPTS) {
      this.logger.warn(
        `会话 ${sessionId} 已自动继续 ${attempts} 次仍失败，停止重试（等用户介入）`,
      );
      return;
    }
    // 同一波失败只排一次延迟补发（多条 error 事件不会叠加成连环重试）。
    if (this.autoContinueTimers.has(sessionId)) {
      return;
    }
    // 终态任务不再补发（收尾流量）：与 tryAutoRestart 同口径。
    const taskId = await this.taskIdOfSession(sessionId);
    if (taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true },
      });
      if (!task || task.status === 'completed' || task.status === 'archived') {
        this.logger.log(`会话 ${sessionId} 归属任务已终态/缺失，跳过自动继续`);
        return;
      }
    }
    const channel = await this.resolveTeamChannel(teamId, teamMemberId);
    if (!channel) {
      return;
    }
    this.logger.warn(
      `会话 ${sessionId} 失败后可恢复（${errorType}），${this.autoContinueDelayMs}ms 后` +
        `自动向**同一会话**补发继续（第 ${attempts + 1}/${AUTO_CONTINUE_MAX_ATTEMPTS} 次）：${error}`,
    );
    const timer = setTimeout(() => {
      this.autoContinueTimers.delete(sessionId);
      void this.performAutoContinue({
        sessionId,
        teamId,
        teamMemberId,
        agentId,
        taskId,
        channelId: channel.id,
        infra,
      });
    }, this.autoContinueDelayMs);
    timer.unref?.();
    this.autoContinueTimers.set(sessionId, timer);
  }

  /**
   * 真正补发「继续」（延迟窗口到期后执行）。
   *
   * 补发前**再核对一次现场**——延迟窗口里现场可能已经变了：
   * - 会话已不是 failed（用户/其他成员的消息已经把它带起来了）→ 跳过，不重复打扰；
   * - 该成员已有执行在飞 → 跳过（同一轮正在跑，再塞一条就是插队打断）。
   */
  private async performAutoContinue(input: {
    sessionId: string;
    teamId: string;
    teamMemberId: string;
    agentId: string;
    taskId: string | null;
    channelId: string;
    infra: boolean;
  }): Promise<void> {
    const {
      sessionId,
      teamId,
      teamMemberId,
      agentId,
      taskId,
      channelId,
      infra,
    } = input;
    try {
      const row = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { status: true, workerId: true },
      });
      if (!row) {
        return;
      }
      if (row.status === SESSION_STATUS.running) {
        this.logger.log(
          `会话 ${sessionId} 已有新一轮在跑，跳过自动继续（不插队）`,
        );
        return;
      }
      // 基础设施失败（serve 僵死/不可达）：worker 心跳仍在但 health=degraded，
      // 此刻补发必然再撞 60s 超时。延后重试且**不消耗重试次数**，等心跳把 worker
      // 恢复为 online（= serve watchdog 恢复）后才真正唤醒会话。
      if (infra && row.workerId) {
        const worker = await this.prisma.worker.findUnique({
          where: { id: row.workerId },
          select: { status: true },
        });
        if (worker && worker.status !== WORKER_STATUS.ONLINE) {
          const retry = setTimeout(() => {
            this.autoContinueTimers.delete(sessionId);
            void this.performAutoContinue(input);
          }, this.autoContinueDelayMs);
          retry.unref?.();
          this.autoContinueTimers.set(sessionId, retry);
          this.logger.warn(
            `会话 ${sessionId} 依赖的 worker=${row.workerId} 尚未恢复（${worker.status}），${this.autoContinueDelayMs}ms 后重试补发（不消耗次数）`,
          );
          return;
        }
      }
      if (
        row.workerId &&
        this.isAgentExecuting(
          row.workerId,
          toExecutionScope(null, teamId),
        )?.has(teamMemberId)
      ) {
        this.logger.log(
          `成员 ${teamMemberId} 已有执行在飞，跳过自动继续（不插队）`,
        );
        return;
      }
      const attempts = this.autoContinueAttempts.get(sessionId) ?? 0;
      this.autoContinueAttempts.set(sessionId, attempts + 1);
      await this.dispatchAgentMention({
        taskId: taskId ?? null,
        teamId,
        channelId,
        text: this.buildWakeText(teamId, teamMemberId),
        targetInstanceId: teamMemberId,
        kind: 'wake',
      });
      this.logger.warn(
        `会话 ${sessionId} 已向同一会话补发继续（第 ${attempts + 1}/${AUTO_CONTINUE_MAX_ATTEMPTS} 次）`,
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `会话 ${sessionId} 自动继续派发失败（等用户/其他成员触发）: ${this.describeError(err)}`,
      );
      void agentId;
    }
  }

  /**
   * 会话连续失败计数 +1（尽力而为，失败只记 debug）。
   *
   * 为什么需要：失败≠会话已坏，但**连续**失败才是坏会话的信号——尤其 DSH 的
   * sessionController 坏会话探活仍返回 200，无法靠 404 发现。任一轮成功即归零
   * （见 handleTaskCompleted），所以这个计数只在「一直失败」时才会涨到阈值。
   */
  private async bumpConsecutiveFailures(sessionId: string): Promise<void> {
    try {
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { consecutiveFailures: { increment: 1 } },
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.debug(
        `会话 ${sessionId} 连续失败计数写入失败: ${this.describeError(err)}`,
      );
    }
  }

  /** 本轮成功 → 连续失败计数归零（只在该会话计数确实非 0 时才写，省一次 DB 往返）。 */
  private async clearConsecutiveFailures(sessionId: string): Promise<void> {
    try {
      await this.prisma.session.updateMany({
        where: { id: sessionId, consecutiveFailures: { gt: 0 } },
        data: { consecutiveFailures: 0 },
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.debug(
        `会话 ${sessionId} 连续失败计数归零失败: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * 失败收口：把仍在 running 的会话状态复位为 idle（保留 instanceRef 等上下文绑定）。
   * 失败事实记在 last_turn_outcome=error，不回写 status=failed（避免下次派发重建会话）。
   */
  private async resetSessionStatusAfterFailure(
    sessionId: string,
  ): Promise<void> {
    try {
      const res = await this.prisma.session.updateMany({
        where: { id: sessionId, status: SESSION_STATUS.running },
        data: { status: SESSION_STATUS.idle, busyState: 'idle' },
      });
      if (res.count > 0) {
        this.logger.log(
          `[dispatcher] 会话 ${sessionId} 失败收口：status running → idle`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `[dispatcher] 会话 ${sessionId} 失败收口复位 status 失败: ${this.describeError(err)}`,
      );
    }
  }

  /** team-mode 失败回流 → 团队频道内该 agent 最新 processing 消息标记 failed（无则新建）。 */
  private async failTeamProcessingMessage(
    teamId: string,
    teamMemberId: string,
    agentId: string,
    errorText: string,
  ): Promise<void> {
    try {
      const channel = await this.resolveTeamChannel(teamId, teamMemberId);
      if (!channel) {
        return;
      }
      // 两段式取行（与 findMessagePageIds / handleTaskCompleted 同款）：
      // content JSON 可达数百 KB，若 findFirst 同时 select content + orderBy createdAt，
      // MySQL 会把大行带入排序缓冲区报 1038 Out of sort memory（线上 s_0000000077
      // 失败时即命中该错误，processing 消息未能标 failed）。先只取 id，再按主键取 content。
      const processingId = await this.prisma.message.findFirst({
        where: {
          channelId: channel.id,
          senderType: SENDER_TYPE.agent,
          senderId: agentId,
          status: MESSAGE_STATUS.processing,
        },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      const processingRow = processingId
        ? await this.prisma.message.findUnique({
            where: { id: processingId.id },
            select: { id: true, content: true },
          })
        : null;
      // ⚠️ **保留已生成的流式内容**，只在末尾追加一条 error part。
      //
      // 原先这里是 `content = { text: errorText, parts: [] }` —— 整轮已流式展示的
      // 思考/工具/正文**全部被抹掉**，界面上只剩一句错误。用户实测（2026-11-04 08:42）
      // 的原话是「模型思考和之前的消息都不见了」，其实是失败落库把它们清空了。
      // 失败不该毁掉已经产出的内容：保留原 parts + 文本，追加 {type:'error'} 让前端
      // 在内容之后渲染红色错误块（MsgError kind=failed）。
      const prevContent = (processingRow?.content ?? null) as {
        text?: unknown;
        parts?: unknown;
      } | null;
      const prevText =
        typeof prevContent?.text === 'string' ? prevContent.text : '';
      const prevParts = Array.isArray(prevContent?.parts)
        ? (prevContent.parts as unknown[])
        : [];
      const content = {
        text: prevText,
        parts: [
          ...prevParts,
          {
            type: 'error',
            kind: 'failed',
            detail: errorText,
            id: 'error:run-failed',
          },
        ],
      } as Prisma.InputJsonValue;
      const message = processingRow
        ? await this.prisma.message.update({
            where: { id: processingRow.id },
            data: { content, status: MESSAGE_STATUS.failed } as any,
          })
        : await this.prisma.message.create({
            data: {
              id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
              channelId: channel.id,
              taskId: null,
              senderType: SENDER_TYPE.agent,
              senderId: agentId,
              senderInstanceId: teamMemberId,
              content,
              mentions: null,
              status: MESSAGE_STATUS.failed,
            } as any,
          });
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        { message: this.toMessageDto(message) },
        { type: 'channel', id: channel.id },
      );
      this.logger.warn(
        `agent ${agentId} 处理失败，消息 ${message.id} 标记 failed：${errorText}`,
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `agent ${agentId} 失败消息落库失败: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * 派发失败可见反馈：向触发消息所在频道落一条 system 消息并广播。
   *
   * 场景：控制面调 worker 执行端点（POST /execute、POST /sessions）失败——如 worker
   * 心跳正常（出站可达）但宿主机 4198 端口被防火墙拦截（入站不可达）时，用户发消息后
   * 不会收到任何回复；只有 SSE agent.error 且页面刷新即消失。本方法把失败原因与排查
   * 提示持久化到聊天记录，确保用户/成员都能看到。
   *
   * 纯降级路径：落库或广播失败绝不覆盖原始错误（dispatch 仍会 emitError/agent.error）。
   */
  private async publishDispatchFailureNotice(params: {
    channelId: string;
    teamId: string | null;
    agentId: string;
    teamMemberId?: string | null;
    sessionId?: string | null;
    taskId?: string | null;
    reason: string;
  }): Promise<void> {
    try {
      const alias = params.teamMemberId
        ? await this.memberAlias(params.teamMemberId, params.agentId)
        : params.agentId;
      const reason = params.reason.trim().replace(/[。.]+$/, '');
      const reachability =
        /请求超时|fetch failed|ECONN|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|socket hang up|worker\s+\S+\s+不可用|HTTP 50[23]/i.test(
          reason,
        );
      const hint = reachability
        ? '请检查该 worker 节点是否在线，以及控制面到 worker 执行端点（WORKER_EXEC_PORT，默认 4198 端口）的网络/防火墙是否放行，然后重试。'
        : /无可用 worker/i.test(reason)
          ? '请先启动或恢复可用的 worker 节点后重试。'
          : '请检查失败原因后重试。';
      const sessionPart = params.sessionId
        ? `（session ${params.sessionId}）`
        : '';
      const text =
        `【消息未送达】${alias}${sessionPart}：${reason}。` +
        `本轮消息未能送达该成员，未产生回复。${hint}`;
      const created = await this.prisma.message.create({
        data: {
          id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
          channelId: params.channelId,
          taskId: params.taskId ?? null,
          senderType: SENDER_TYPE.system,
          senderId: null,
          senderInstanceId: null,
          content: { text, parts: [] } as Prisma.InputJsonValue,
          mentions: null,
          status: MESSAGE_STATUS.sent,
        } as any,
      });
      if (!created) {
        return;
      }
      const dto = this.toMessageDto(created);
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        { message: dto },
        { type: 'channel', id: params.channelId },
      );
      if (params.teamId) {
        await this.realtime.broadcast(
          EVENT_TYPES.CHAT_MESSAGE_NEW,
          { message: dto },
          { type: 'team', id: params.teamId } as any,
        );
      }
      this.logger.warn(
        `[dispatcher] 派发失败已通知会话 message=${created.id} channel=${params.channelId} ` +
          `agent=${params.agentId} session=${params.sessionId ?? '-'}: ${reason}`,
      );
    } catch (err) {
      void err; // 故意忽略：反馈落库失败不改变原始派发失败语义
      this.logger.error(
        `[dispatcher] 派发失败通知落库失败 channel=${params.channelId} agent=${params.agentId}: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * 异常终止通知（缺陷 5）：成员会话**异常终止**（执行失败 / 事件静默判败 / 空闲判死）
   * 时，主动在**团队群聊**落一条系统消息（带终止原因 + sessionId），有任务时另落一条
   * task_event —— 让主 Agent 与人类用户都能追溯，而不是只留下一个静默的 idle/failed 状态。
   *
   * 幂等：同一 (sessionId, reasonType) 只发一次——内存去重（新一轮派发即清，
   * 与 failedSessions 同步）+ 群聊内同标记扫描（进程重启后内存去重失效时的兜底）。
   * 正常完成不经过本方法（完工走回执），故不会与回执重复通知。
   */
  private async publishTerminationNotice(params: {
    sessionId: string;
    teamId: string;
    teamMemberId: string;
    agentId: string;
    reason: string;
    reasonType: string;
  }): Promise<void> {
    const { sessionId, teamId, teamMemberId, agentId, reason, reasonType } =
      params;
    const key = `${sessionId}:${reasonType}`;
    if (this.terminationNotices.has(key)) {
      return;
    }
    this.terminationNotices.add(key);
    try {
      const channel = await this.prisma.chatChannel.findFirst({
        where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
        select: { id: true },
      });
      if (!channel) {
        this.logger.warn(
          `[dispatcher] 异常终止通知跳过：团队 ${teamId} 无群聊频道 session=${sessionId} type=${reasonType}`,
        );
        return;
      }
      // 任务归属取会话行的 taskId（事件负载里的 taskId 可能是 `team:<id>` 伪 scope，
      // 不能直接写 task_events 的外键列）。
      const taskId = await this.taskIdOfSession(sessionId);
      const alias = await this.memberAlias(teamMemberId, agentId);
      /**
       * 终止者是否**就是主 Agent**：决定通知文案的收件人。
       *
       * 原文案一律「请主 Agent 复核该成员」—— 但主 Agent 自己被杀时（实测 v2-driver
       * 请求超时 600s），这句话指向一个已经不在场的收件人，等于没人被通知。
       * 主 Agent 被终止时改请**人工**介入（人类用户是唯一还能兜底的人）。
       */
      const mainAgentMemberId =
        (
          await this.prisma.team.findUnique({
            where: { id: teamId },
            select: { mainAgentMemberId: true },
          })
        )?.mainAgentMemberId ?? null;
      const terminatedIsMainAgent =
        !!mainAgentMemberId && mainAgentMemberId === teamMemberId;
      const text = terminatedIsMainAgent
        ? `【主 Agent 会话异常终止】${alias}（session ${sessionId}，终止类型 ${reasonType}）：` +
          `${reason}。主 Agent 本轮未能完成汇总/推进，且无其他 Agent 可代为接管，` +
          `请人工复核该会话产出，决定是否重新派发或手动推进。`
        : `【成员会话异常终止】${alias}（session ${sessionId}，终止类型 ${reasonType}）：` +
          `${reason}。请主 Agent 复核该成员本轮产出与回执，决定是否重新派发。`;
      const existing = await this.findTerminationNotice(
        channel.id,
        sessionId,
        reasonType,
      );
      if (existing) {
        this.logger.warn(
          `[dispatcher] 异常终止通知已存在（幂等跳过）message=${existing} session=${sessionId} type=${reasonType}`,
        );
        return;
      }
      const message = await this.prisma.message.create({
        data: {
          id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
          channelId: channel.id,
          taskId: taskId ?? null,
          senderType: SENDER_TYPE.system,
          senderId: null,
          senderInstanceId: null,
          content: { text, parts: [] } as Prisma.InputJsonValue,
          mentions: null,
          status: MESSAGE_STATUS.sent,
        } as any,
      });
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        { message: this.toMessageDto(message) },
        { type: 'channel', id: channel.id },
      );
      if (taskId) {
        await this.prisma.taskEvent.create({
          data: {
            id: await this.idGen.nextId(TASK_EVENT_ID_PREFIX),
            taskId,
            eventType: 'session.terminated',
            fromStatus: null,
            toStatus: null,
            actorType: 'system',
            actorId: null,
            metadata: {
              sessionId,
              reason,
              reasonType,
              agentId,
              teamMemberId,
              teamId,
            } as Prisma.InputJsonValue,
          },
        });
      }
      this.logger.warn(
        `[dispatcher] 异常终止已通知群聊 message=${message.id} session=${sessionId} type=${reasonType} team=${teamId}`,
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.terminationNotices.delete(key);
      this.logger.error(
        `[dispatcher] 异常终止通知失败 session=${sessionId} type=${reasonType}: ${this.describeError(err)}`,
      );
    }
  }

  /** 群聊内既有同 (sessionId, reasonType) 终止通知 → 返回其 messageId（幂等兜底；无则 null）。 */
  private async findTerminationNotice(
    channelId: string,
    sessionId: string,
    reasonType: string,
  ): Promise<string | null> {
    try {
      const rows = await this.prisma.message.findMany({
        where: {
          channelId,
          senderType: SENDER_TYPE.system,
          createdAt: {
            gte: new Date(Date.now() - TERMINATION_NOTICE_WINDOW_MS),
          },
        },
        orderBy: { createdAt: 'desc' },
        take: TERMINATION_NOTICE_SCAN_LIMIT,
        select: { id: true, content: true },
      });
      for (const row of (rows ?? []) as Array<{
        id: string;
        content: unknown;
      }>) {
        const text = this.extractHistoryMessageText(
          row.content as Prisma.JsonValue,
        );
        if (!text) continue;
        if (
          text.includes(`session ${sessionId}`) &&
          text.includes(`终止类型 ${reasonType}`)
        ) {
          return row.id;
        }
      }
      return null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `[dispatcher] 异常终止通知幂等探针读错（fail-open 继续发）: ${this.describeError(err)}`,
      );
      return null;
    }
  }

  /** 成员别名（teamMember.alias → agent.name → agentId 兜底）。 */
  private async memberAlias(
    teamMemberId: string,
    agentId: string,
  ): Promise<string> {
    try {
      const row = await (this.prisma as any).teamMember?.findUnique?.({
        where: { id: teamMemberId },
        select: { alias: true, agent: { select: { name: true } } },
      });
      return row?.alias ?? row?.agent?.name ?? agentId ?? teamMemberId;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      // 查成员别名失败：降级用 agentId/teamMemberId（身份可追溯性下降但不中断通知）
      return agentId || teamMemberId;
    }
  }

  /** 会话行的任务归属（null = 团队会话无任务锚点；读错按 null 处理，不阻断通知）。 */
  private async taskIdOfSession(sessionId: string): Promise<string | null> {
    try {
      const row = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { taskId: true },
      });
      return row?.taskId ?? null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      // 查会话归属失败：降级为无任务归属（不写 task_events）
      return null;
    }
  }

  // ------------------------------------------------------------------
  // 私有工具
  // ------------------------------------------------------------------

  /**
   * F2 C1（CRITICAL）+ F3 MAJOR-1（增量检测）：自持轮询完成判定——下发 prompt 后 server
   * 侧每 500ms 拉取 worker GET /sessions/:id/messages，**只检测本轮 dispatch 之后新增的消息**中
   * 是否出现 step-finish(reason=stop)（pollCursors 记录已消费到的最新消息 id，复用会话
   * 时不误命中上一次会话的 step-finish）→ handlePolledCompletion 落库+广播+emitFinal。
   * 默认超时（dispatchTimeoutMs）→ failedSessions 标记防迟到回流；emitError 由 watchdog
   * 统一触发（避免双 emitError）。
   * ⚠️ 方案 A：dispatch 主链路已切换为调 worker 执行端点 POST /execute + ingress 事件回流，
   * **dispatch 不再调用本方法**。本方法保留仅作兜底/测试路径（单测直接调用验证轮询语义）。
   */
  private async pollForCompletion(params: {
    worker: WorkerEndpointRef;
    opencodeSessionId: string;
    taskId: string;
    agentId: string;
    sessionId: string;
    /**
     * F4 消息来源频道（DispatchRequest.channelId 透传）：轮询回流时作为
     * preferredChannelId（用户实际触发的路径，群聊优先）。
     */
    channelId?: string;
    startedAt?: number;
    /**
     * F3 MAJOR-1 残留修复：下发 prompt 前基线 cursor（dispatch 前置取定，此时驱动端
     * 尚未创建本次 assistant 占位消息，不会落在占位上）。null=无历史（首次会话，
     * messagesAfter(null) 返回全部）；undefined=未提供（前置取基线失败）→ 回退既有
     * 游标或兜底首轮自取。
     */
    baselineCursor?: string | null;
  }): Promise<void> {
    const deadline = Date.now() + this.dispatchTimeoutMs;
    // F3 MAJOR-1：增量 poll 游标——上次已消费到的最新消息 id；复用会话第二次 dispatch
    // 时从上次已消费位置继续。F3 残留修复：优先使用 dispatch 在下发 prompt 前取的
    // 基线（绝对正确，无占位污染）；未提供才回退 pollCursors 既有游标（跨轮续接）。
    let cursor: string | null | undefined;
    if (params.baselineCursor !== undefined) {
      cursor = params.baselineCursor;
      if (cursor !== null) {
        this.pollCursors.set(params.sessionId, cursor);
      }
    } else {
      cursor = this.pollCursors.get(params.sessionId);
    }
    let initialized = cursor !== undefined;
    let firstTextAt: number | null = null;
    while (Date.now() < deadline) {
      let messages: unknown[];
      try {
        messages = await this.workerClient.getMessages(
          params.worker,
          params.opencodeSessionId,
        );
      } catch (err) {
        void err; // 故意忽略：降级路径，错误原因不改变语义
        // 会话失效（worker 侧 404 + SESSION_NOT_FOUND）：会话在驱动端已不存在
        // （serve 重启/容器重建）⇒ 重试没有意义，只会把超时窗口空转到头。
        // ⇒ 走**会话重建路径**：解绑平台会话（清 instanceRef）→ 下一轮分派新建会话。
        if (isWorkerSessionInvalid(err)) {
          this.logger.warn(
            `agent ${params.agentId} 轮询 getMessages：会话已失效（${params.opencodeSessionId}），解绑会话待重建: ${this.describeError(err)}`,
          );
          await this.sessionLifecycle
            .unbindSession(params.sessionId)
            .catch((unbindErr: unknown) =>
              this.logger.error(
                `会话失效解绑失败 session=${params.sessionId}: ${this.describeError(unbindErr)}`,
              ),
            );
          return;
        }
        // getMessages 失败（worker 暂时不可达）：超时窗口内继续重试
        this.logger.warn(
          `agent ${params.agentId} 轮询 getMessages 失败: ${this.describeError(err)}`,
        );
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      const lastId = this.lastMessageId(messages);
      if (!initialized) {
        // F3 MAJOR-1 残留修复：兜底首轮基线（前置基线失败/无既有游标场景）——用
        // baselineId 跳过空 assistant 占位（下发 prompt 后驱动端创建的本次回复占位，
        // parts=[]），基线落在本次 user prompt 消息（或更早）上，防 messagesAfter
        // 永空（m_37 超时根因）；不检测本轮。
        cursor = this.baselineId(messages);
        this.pollCursors.set(params.sessionId, cursor);
        initialized = true;
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      const fresh = this.messagesAfter(messages, cursor ?? null);
      // F3 MINOR-3：记录首字出现时间（新消息中第一个非 synthetic text part），
      // QA 报告首字延迟依据；不优化模型响应速度（受模型/网络影响）
      if (firstTextAt === null && this.hasTextPart(fresh)) {
        firstTextAt = Date.now();
        const delta =
          params.startedAt !== undefined
            ? firstTextAt - params.startedAt
            : null;
        this.logger.log(
          `agent ${params.agentId} 首字出现${delta !== null ? `（dispatch 后 ${delta}ms）` : ''}`,
        );
      }
      // OBS-009：step-finish(reason=error)/error part → 模型调用失败，立即 emitError +
      // agent.error 广播快速返回（不再静默等到 dispatchTimeoutMs 超时才报错）。标记
      // failedSessions 复用现有逻辑——迟到回流（ingress/轮询）跳过落库防双写。
      const pollError = findError(fresh);
      if (pollError !== undefined) {
        this.pollCursors.set(params.sessionId, lastId ?? cursor);
        this.clearPendingWatchdog(params.taskId, params.agentId);
        this.failedSessions.add(params.sessionId);
        const message = `agent 处理失败：${pollError}`;
        this.logger.error(`agent ${params.agentId} ${message}`);
        this.emitError({
          taskId: params.taskId,
          agentId: params.agentId,
          error: message,
        });
        void this.broadcastAgentError({
          taskId: params.taskId,
          agentId: params.agentId,
          level: 'retry',
          errorType: 'model_error',
          message,
        });
        await this.finishTurnAndDrain(
          params.sessionId,
          SESSION_TURN_STATUS.failed,
          { error: message },
        );
        return;
      }
      if (findFinish(fresh)) {
        this.pollCursors.set(params.sessionId, lastId ?? cursor);
        this.clearPendingWatchdog(params.taskId, params.agentId);
        await this.handlePolledCompletion(params, fresh);
        return;
      }
      if (lastId !== null && lastId !== cursor) {
        this.pollCursors.set(params.sessionId, lastId);
      }
      await sleep(POLL_INTERVAL_MS);
    }
    // 超时：标记失败防迟到回流（emitError 由 watchdog 同步触发，不重复 emit）
    this.failedSessions.add(params.sessionId);
    this.logger.error(
      `agent ${params.agentId} 自持轮询超时（${this.dispatchTimeoutMs / 1000}s 未出现 step-finish）`,
    );
    await this.finishTurnAndDrain(
      params.sessionId,
      SESSION_TURN_STATUS.expired,
      { error: 'poll_timeout' },
    );
  }

  /** F2 C1：轮询完成 → handleTaskCompleted（幂等检查：failedSessions/completedSessions）。
   *  F3 MAJOR-2：从回复文本提取产出物声明（12 篇 §3.1/§8.2）——原 poll 路径不携带
   *  artifacts 字段，归档循环拿到空数组（M4「产出物自动归档」不可用）；无声明 → 空数组。 */
  private async handlePolledCompletion(
    params: {
      taskId: string;
      agentId: string;
      sessionId: string;
      channelId?: string;
    },
    messages: unknown[],
  ): Promise<void> {
    if (this.failedSessions.has(params.sessionId)) {
      this.logger.warn(
        `session ${params.sessionId} 已超时失败，迟到的轮询回流跳过落库`,
      );
      return;
    }
    if (this.completedSessions.has(params.sessionId)) {
      this.logger.debug(
        `session ${params.sessionId} 已由 ingress 回流落库，跳过轮询回流`,
      );
      return;
    }
    const finish = findFinish(messages);
    const text = aggregateText(messages);
    await this.handleTaskCompleted({
      taskId: params.taskId,
      agentId: params.agentId,
      sessionId: params.sessionId,
      // F4 回流频道透传：消息来源频道随 payload 交 handleTaskCompleted 落库团队频道
      channelId: params.channelId,
      text,
      parts: (messages as PollMessageShape[]).flatMap((m) => m.parts ?? []),
      tokens: finish?.tokens,
      cost: finish?.cost,
      // F3 MAJOR-2：回复含产出物声明 → 提取后经 handleTaskCompleted 走 onArtifactSubmitted
      artifacts: extractArtifacts(text),
    });
  }

  /** doclib 上下文组装（12 篇 §8.2 注入格式）：产出物清单 + 各文档最新版本正文。 */
  private async buildDoclibContext(taskId: string): Promise<string> {
    const artifacts = await this.prisma.artifact.findMany({
      where: { taskId },
      select: {
        id: true,
        type: true,
        title: true,
        currentVersion: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (artifacts.length === 0) {
      return '';
    }

    // 各产出物 current_version 正文 + 作者（authorAgentId 在版本行，12 篇 §8.3：历史版本不进上下文）
    const versions = await this.prisma.artifactVersion.findMany({
      where: {
        OR: artifacts.map((a) => ({
          artifactId: a.id,
          version: a.currentVersion,
        })),
      },
      select: { artifactId: true, contentRef: true, authorAgentId: true },
    });
    const versionByArtifact = new Map(versions.map((v) => [v.artifactId, v]));

    const blocks = artifacts.map((a) => {
      const v = versionByArtifact.get(a.id);
      const content = truncateUtf8(v?.contentRef ?? '', this.doclibMaxBytes);
      return (
        `<artifact type="${escapeXml(a.type)}" title="${escapeXml(a.title)}"` +
        ` version="v${a.currentVersion}" author="${escapeXml(v?.authorAgentId ?? 'unknown')}"` +
        ` updated="${a.updatedAt ? a.updatedAt.toISOString().slice(0, 10) : ''}">` +
        `${escapeXml(content)}</artifact>`
      );
    });

    // 总大小防御上限（正常场景不触发；超出时整体截断，可能切裂结尾标签）
    const full = `<doclib>\n${blocks.join('\n')}\n</doclib>`;
    if (Buffer.byteLength(full, 'utf8') <= this.doclibTotalBytes) {
      return full;
    }
    const truncated = truncateUtf8(full, this.doclibTotalBytes);
    // F2 MINOR：截断可能切裂 `</doclib>` 结尾标签 → 去掉残缺片段补完整闭合标签
    if (!truncated.endsWith('</doclib>')) {
      const cut = truncated.lastIndexOf('</doclib');
      const head = cut >= 0 ? truncated.slice(0, cut) : truncated;
      return `${head.trimEnd()}\n</doclib>`;
    }
    return truncated;
  }

  /**
   * 群聊历史上下文组装（新需求：@agent 触发时带上来源频道 sent 历史，含未 @agent 的消息）：
   * ① 查询 channelId 频道 status=sent 历史（排除当前触发消息，避免重复），时间升序；
   * ② 每条取 content.text（用户=正文；agent=已排除 reasoning 的结论性文本），标注发言者；
   * ③ 按条累加 + 总量截断（对齐 doclib 32KB 语义，防超长 prompt）；空历史 → 空串（不注入）。
   */
  private async buildChatHistoryContext(
    channelId: string,
    excludeMessageId: string,
  ): Promise<string> {
    const messages = await this.prisma.message.findMany({
      where: {
        channelId,
        status: MESSAGE_STATUS.sent,
        NOT: { id: excludeMessageId },
      },
      select: { id: true, senderType: true, content: true },
      orderBy: { createdAt: 'asc' },
    });
    if (messages.length === 0) {
      return '';
    }
    const lines: string[] = [];
    let totalBytes = 0;
    for (const m of messages) {
      // 防御：查询 where 已排除触发消息，此处按 id 再滤一次（测试/mock 场景下 NOT 不生效）
      if (m.id === excludeMessageId) {
        continue;
      }
      const text = this.extractHistoryMessageText(m.content);
      if (!text) {
        continue;
      }
      const line = `${this.historySpeakerLabel(m.senderType)}: ${text}`;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (totalBytes + lineBytes > this.chatHistoryMaxBytes) {
        // 超总量：首条即超限 → 单条截断注入保前缀；否则停止追加保留已有前缀
        if (lines.length === 0) {
          lines.push(truncateUtf8(line, this.chatHistoryMaxBytes));
        }
        break;
      }
      lines.push(line);
      totalBytes += lineBytes;
    }
    if (lines.length === 0) {
      return '';
    }
    return `[群聊历史消息]\n${lines.join('\n')}`;
  }

  /** 从消息 content（Prisma Json）提取结论性文本：非对象/缺 text/非字符串 → undefined（跳过不抛错）。 */
  private extractHistoryMessageText(
    content: Prisma.JsonValue,
  ): string | undefined {
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      return undefined;
    }
    const text = (content as Record<string, unknown>).text;
    return typeof text === 'string' && text.trim() ? text : undefined;
  }

  /** 历史消息发言者标注：用户 → 用户，agent → Agent，其他（system 等）→ 系统。 */
  private historySpeakerLabel(senderType: string): string {
    if (senderType === SENDER_TYPE.user) {
      return '用户';
    }
    if (senderType === SENDER_TYPE.agent) {
      return 'Agent';
    }
    return '系统';
  }

  private async forwardToGroup(
    taskId: string,
    agentId: string,
    content: Prisma.InputJsonValue,
    sessionId: string | undefined,
    mainChannelId: string,
    attachment?: { url: string; name: string },
  ): Promise<void> {
    try {
      const task = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      const teamId = task?.teamId ?? null;
      if (!teamId) return;
      const group = await this.prisma.chatChannel.findFirst({
        where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
        select: { id: true },
      });
      if (!group || group.id === mainChannelId) {
        return;
      }
      const ext = attachment
        ? (FileStorageService.extractExtension(attachment.name) ?? '')
        : '';
      const groupMessage = await this.prisma.message.create({
        data: {
          id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
          channelId: group.id,
          taskId,
          senderType: SENDER_TYPE.agent,
          senderId: agentId,
          content,
          mentions: null,
          status: MESSAGE_STATUS.sent,
          ...(attachment
            ? {
                attachmentUrl: attachment.url,
                attachmentName: attachment.name,
                attachmentType: ext,
              }
            : {}),
        } as any,
      });
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        { message: this.toMessageDto(groupMessage) },
        { type: 'channel', id: group.id },
      );
      this.logger.log(
        `agent ${agentId} 群聊转发（对外结果）message=${groupMessage.id}（session=${sessionId ?? '-'}）`,
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `agent ${agentId} 群聊转发失败: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * C7：模型解析优先级链（阶段 1，Agent→模板）：Agent.defaultModelId 显式非空直接用；
   * 否则沿 baseAgentId 链向上取最近非空 defaultModelId（模板默认；链可多层 clone of clone，
   * 取自 type=template 祖先或任意非空 defaultModelId 祖先，seed 已预置模板模型）。
   * 全链无配置 → null（不指定模型，由 worker 默认/serve 默认兜底）。
   */
  /** 群聊默认模型（Team.defaultModelId，md_ 行 id）→ providerID/modelID。 */
  private async resolveTeamDefaultModelId(
    teamId: string,
  ): Promise<string | null> {
    try {
      const row = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { defaultModelId: true },
      });
      return await this.toProviderModelRef(row?.defaultModelId ?? null);
    } catch (err) {
      void err;
      return null;
    }
  }

  private async resolveMemberOverrideModelId(
    teamMemberId: string,
  ): Promise<string | null> {
    const repo = (this.prisma as any).teamMember;
    if (!repo || typeof repo.findFirst !== 'function') {
      return null;
    }
    try {
      const row = (await repo.findFirst({
        where: { id: teamMemberId },
        select: {
          overrideModelId: true,
          member: { select: { defaultModelId: true } },
        },
      })) as {
        overrideModelId: string | null;
        member?: { defaultModelId: string | null } | null;
      } | null;
      // 优先级：席位级覆盖 > 平台成员默认模型（成员库/会话右栏设置）> Agent 默认。
      // 任一层引用已删除/停用模型时跳过该层、继续尝试下一层（不把失效引用带进链路）。
      const override = await this.toProviderModelRef(row?.overrideModelId);
      if (override) return override;
      return await this.toProviderModelRef(row?.member?.defaultModelId);
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      // 覆盖查询失败不阻断分派：回退 agent 默认模型（增强特性容错）
      this.logger.warn(
        `成员覆盖模型查询失败 teamMemberId=${teamMemberId}，回退 agent 默认模型：${this.describeError(err)}`,
      );
      return null;
    }
  }

  /**
   * 成员级首选 worker（TeamMember.preferredWorkerId，team-worker-node Todo 5）：
   * 成员在会话页显式选择的执行节点；null/空串 = 未设置（跟随团队 / 自动调度）。
   *
   * fail-open：查询缺失/失败不阻断分派，warn 后返回 null（形状完全照抄
   * resolveMemberOverrideModelId 的增强特性容错范式——置顶是增强，不是主链路）。
   * 置顶只是「候选内偏好」，最终可用性由 WorkersService.assignWorker 的四道既有
   * 过滤裁决， resolver 失败绝不被升级成 fail-closed。
   */
  private async resolveMemberPreferredWorkerId(
    teamMemberId: string,
  ): Promise<string | null> {
    const repo = (this.prisma as any).teamMember;
    if (!repo || typeof repo.findFirst !== 'function') {
      return null;
    }
    try {
      const row = (await repo.findFirst({
        where: { id: teamMemberId },
        select: {
          preferredWorkerId: true,
          member: { select: { preferredWorkerId: true } },
        },
      })) as {
        preferredWorkerId: string | null;
        member?: { preferredWorkerId: string | null } | null;
      } | null;
      // 优先级：席位级 > 平台成员默认（成员库/会话右栏设置）。
      return row?.preferredWorkerId ?? row?.member?.preferredWorkerId ?? null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `成员首选 worker 查询失败 teamMemberId=${teamMemberId}，回退自动调度：${this.describeError(err)}`,
      );
      return null;
    }
  }

  /**
   * 团队级首选 worker（Team.preferredWorkerId，team-worker-node Todo 5）：
   * 团队级默认执行节点；null/空串 = 未设置（自动调度）。
   *
   * 两级链（用户决策）在 dispatchForTeamTarget 组链：成员显式 > 团队 > 未设。
   * fail-open 语义同 resolveMemberPreferredWorkerId（查询失败只 warn，不阻断分派）。
   */
  private async resolveTeamPreferredWorkerId(
    teamId: string,
  ): Promise<string | null> {
    const repo = (this.prisma as any).team;
    if (!repo || typeof repo.findFirst !== 'function') {
      return null;
    }
    try {
      const row = (await repo.findFirst({
        where: { id: teamId },
        select: { preferredWorkerId: true },
      })) as { preferredWorkerId: string | null } | null;
      return row?.preferredWorkerId ?? null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `团队首选 worker 查询失败 teamId=${teamId}，回退自动调度：${this.describeError(err)}`,
      );
      return null;
    }
  }

  /**
   * 目标成员**岗位**的边界 correction 与工具屏蔽表（2026-09-21 capability model）。
   *
   * **两条通道分离**（有意）：
   *  - `tools`（记忆/产出物段屏蔽）由 `AgentRole.capabilities`（业务能力点矩阵）推导：
   *    缺失键 ⇒ 允许 ⇒ `'allow'`；显式 `false` ⇒ `'deny'`。未绑岗位 → null（不屏蔽）。
   *  - `correction`（prompt 关注点，非授权）保持既有来源：`resolveByRole({roleKey})` 读
   *    内置约定策略行 `ep_<roleKey>`（DB 可编辑值胜出），行缺失/外部自定义岗位 → 回退
   *    `role.key`（未绑岗位回退 `agent.agentKey`）常量派生的 `resolveConstantPolicySource`；
   *    均无 → null。correction 返回前经 `canonicalizeCorrection` 按角色 `handoffTo` 声明序
   *    重排（DB MySQL JSON 键序与常量声明序不同，不重排会改变渲染出的转交顺序）。
   */
  private async resolveBoundaryAndTools(
    agent: AgentIdentityInfo,
    role: MemberRoleAuthority | null,
  ): Promise<{
    correction: BoundaryCorrection | null;
    tools: Record<string, AgentToolState> | null;
  }> {
    // 常量名优先取岗位 key（内置 7 名 key === 模板 agentKey ⇒ 存量同值）；未绑岗位的
    // 存量/单测路径回退 agentKey（与引入前逐字节一致）。
    const constantName = agentKeyToVteamAgentName(role?.key ?? agent.agentKey);
    const capabilityTools = role
      ? capabilityMatrixToToolStates(role.capabilities ?? {})
      : null;
    if (this.executionPolicyService && role) {
      try {
        const resolved = await this.executionPolicyService.resolveByRole({
          roleKey: role.key,
        });
        if (resolved) {
          return {
            correction: canonicalizeCorrection(
              resolved.correction,
              constantName ?? resolved.agentName,
            ),
            tools: capabilityTools,
          };
        }
      } catch (err) {
        void err; // 故意忽略：降级路径，错误原因不改变语义
        // 策略解析异常不阻断分派 → 回退常量派生
        this.logger.warn(
          `岗位策略解析失败 role=${role.key}，回退常量派生：${this.describeError(err)}`,
        );
      }
    }
    if (constantName) {
      const constant = resolveConstantPolicySource(constantName);
      return {
        correction: constant?.config.correction ?? null,
        // 已绑岗位 → 能力矩阵推导（capability model）；未绑岗位（存量路径）→ 常量工具集
        //（与引入 capability model 前逐字节一致，Q5 不再新增此类成员）。
        tools: role ? capabilityTools : (constant?.config.tools ?? null),
      };
    }
    return { correction: null, tools: capabilityTools };
  }

  private async resolveAgentModelId(agentId: string): Promise<string | null> {
    let currentId: string | null = agentId;
    for (
      let depth = 0;
      currentId && depth < MAX_BASE_AGENT_CHAIN_DEPTH;
      depth++
    ) {
      const row = await this.prisma.agent.findUnique({
        where: { id: currentId },
        select: {
          id: true,
          defaultModelId: true,
          baseAgentId: true,
          type: true,
        },
      });
      if (!row) {
        return null;
      }
      if (row.defaultModelId) {
        // 校验模型仍存在且 enabled；失效（已删除/停用）则跳过本层继续沿 baseAgent 链回退
        const usable = await this.toProviderModelRef(row.defaultModelId);
        if (usable) return usable;
        this.logger.warn(
          `Agent ${row.id} 默认模型不可用（已删除/停用）：${row.defaultModelId}，回退 baseAgent 链`,
        );
      }
      if (!row.baseAgentId || row.type === 'template') {
        return null;
      }
      currentId = row.baseAgentId;
    }
    return null;
  }

  /** Agent.defaultModelId（`provider/model`）→ opencode serve 模型选择；缺省/非法 → null。 */
  /**
   * 模型引用归一 + 存活性校验：
   * - `md_…`：查目录行（必须存在且 enabled）→ `${providerID}/${modelID}`；
   * - `provider/model`：查目录行（providerID+modelID，必须存在且 enabled）→ 原引用；
   * - 其它形态（空/无斜杠/非法）：返回 null。
   *
   * 任何失效引用（模型已删除 / 已停用 / 查询异常）都返回 null 并 warn（fail-open）——
   * 调用方沿既有优先级链回退后续模型，绝不把已删除模型的引用下发给 worker
   * （否则 worker 侧会报 Model unavailable / 上游 Invalid token）。
   */
  private async toProviderModelRef(
    raw: string | null | undefined,
  ): Promise<string | null> {
    const value = (raw ?? '').trim();
    if (!value) return null;
    if (value.startsWith('md_')) {
      try {
        const row = await this.prisma.model.findUnique({
          where: { id: value },
          select: { providerID: true, modelID: true, enabled: true },
        });
        if (!row || row.enabled === false) {
          this.logger.warn(
            `模型引用不可用（目录行不存在或已停用）id=${value}（配置指向了已删除/停用的模型？）`,
          );
          return null;
        }
        return `${row.providerID}/${row.modelID}`;
      } catch (err) {
        this.logger.warn(
          `模型引用解析异常 id=${value}：${this.describeError(err)}（回退后续模型链）`,
        );
        return null;
      }
    }
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) {
      this.logger.warn(
        `模型引用格式非法（需 provider/model 或 md_）：${value}`,
      );
      return null;
    }
    const providerID = value.slice(0, slash);
    const modelID = value.slice(slash + 1);
    try {
      const row = await this.prisma.model.findFirst({
        where: { providerID, modelID, enabled: true },
        select: { id: true },
      });
      if (!row) {
        this.logger.warn(
          `模型引用不可用（模型不存在或已停用）：${value}（模型可能已在模型管理删除/停用？）`,
        );
        return null;
      }
      return value;
    } catch (err) {
      this.logger.warn(
        `模型引用解析异常 ${value}：${this.describeError(err)}（回退后续模型链）`,
      );
      return null;
    }
  }

  private toModelSelection(
    defaultModelId: string | null | undefined,
  ): { providerID: string; modelID: string } | null {
    if (!defaultModelId) {
      return null;
    }
    // 用**第一个**斜杠切：providerID 不含 '/'，而 modelID 可能带 '/'（如 commandcode
    // 的 deepseek/deepseek-v4.1-flash）。用 lastIndexOf 会把 providerID 切成
    // 「commandcode/deepseek」，worker 侧报 Model unavailable。
    const slash = defaultModelId.indexOf('/');
    if (slash <= 0 || slash === defaultModelId.length - 1) {
      return null;
    }
    return {
      providerID: defaultModelId.slice(0, slash),
      modelID: defaultModelId.slice(slash + 1),
    };
  }

  /**
   * 事件静默自愈 watchdog（滑动窗口）：dispatch 调 worker 执行端点后武装；此后每个非终态
   * 回流事件（session.updated(running)/delta/agent.status）经 handleSessionActivity 滑动
   * 重武装——窗口度量「距最近一次事件」而非「距 dispatch」，覆盖首字出现之后的中途静默
   * （worker 侧 exec-server.ts「首字出现后无完成超时」+ AGENT_IDLE_TIMEOUT_MS=0 时无其它兜底）。
   *
   * 三条探活路径（优先级/职责切分，勿互相抢跑）：
   * ① worker 首字探测 300s（worker 侧 env 见 worker/src/config.ts，默认 300000，worker/src/driver/prompt-await.ts:267）：
   *    token/模型诊断唯一归 worker——它持有会话、能 abort、附 serve 诊断；
   * ② server 事件静默 600s 滑动 ×3（本 watchdog，DEFAULT_SILENT_SESSION_WAKE_MS）：
   *    阈值 > worker 300s，永不抢跑 ①；到期先查心跳，worker 已 offline → 立即失败不唤醒，
   *    在线 → tryAutoRestart 唤醒（最多 MAX_SILENT_WAKE_ATTEMPTS 次，每次重武装完整窗口）；
   * ③ 心跳 10s 上报 / 30s 判离线（WORKER_HEARTBEAT_INTERVAL_MS=10_000，
   *    server/src/workers/workers.constants.ts + workers.service.ts HealthChecker）：
   *    进程死亡的探活走这条路，本 watchdog 的 offline 快速失败依赖它。
   *
   * 同时通过 DB 活动列记录空闲判死追踪起点（活动事件刷新，超 AGENT_IDLE_TIMEOUT_MS 判死）。
   * OBS-009：poll 已快速失败（failedSessions 已标记）时跳过注册。
   */
  private startPendingWatchdog(
    scope: string,
    agentId: string,
    sessionId: string,
    workerId: string,
    teamMemberId: string,
  ): void {
    if (this.silentSessionWakeMs <= 0) {
      return;
    }
    if (this.failedSessions.has(sessionId)) {
      return;
    }
    const dispatchedAt = this.armSilenceWatchdog({
      scope,
      agentId,
      sessionId,
      workerId,
      teamMemberId,
    });
    // 空闲判死追踪起点写入 DB（活动事件经 handleSessionActivity 刷新）。
    void this.persistSessionActivity(sessionId, new Date(dispatchedAt));
    this.startIdleScan();
  }

  /**
   * 武装静默 deadline（注册与唤醒重试共用）：同键旧轮清理（timer + durable 行 best-effort
   * 取消）→ 新 setTimeout（捕获本轮 sessionId，防旧 timer 收割新一轮）→ 注册 pending 映射
   * → 落 durable 行（due = 本轮 deadlineAt）。返回本轮注册时刻，调用方据此写 DB 活动列。
   * 世代号 dispatchedAt 一经注册不再改写；事件滑动重武装只推 timer/deadlineAt（不落 DB 行）。
   */
  private armSilenceWatchdog(args: {
    scope: string;
    agentId: string;
    sessionId: string;
    workerId: string;
    teamMemberId: string;
  }): number {
    const { scope, agentId, sessionId, workerId, teamMemberId } = args;
    const key = `${scope}:${agentId}`;
    const existing = this.pending.get(key);
    let activitySeen = false;
    if (existing) {
      clearTimeout(existing.timer);
      this.pendingBySession.delete(existing.sessionId);
      // 旧轮被取代：其唤醒计数一并作废（防静默旧会话计数悬挂）。
      if (existing.sessionId !== sessionId) {
        this.silentWakeAttempts.delete(existing.sessionId);
      } else {
        // 同会话重武装（唤醒重试）：保留「已见事件」标记（空闲判死否决依据）。
        activitySeen = existing.activitySeen;
      }
      // 同键重注册：旧 durable deadline 一并取消（best-effort），防旧行误收割新一轮
      // （唤醒重试时本行即被取代的旧行；正 firing 的行 cancel 幂等兜底）。
      void this.cancelSilenceTrigger(
        existing.triggerDedupKey,
        '新一轮派发已取代该静默等待',
      );
    }
    const dispatchedAt = Date.now();
    const deadlineAt = dispatchedAt + this.silentSessionWakeMs;
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      // 同键已被更新一轮（session 不同）→ 本 timer 是旧轮残留，不收割。
      if (!current || current.sessionId !== sessionId) {
        return;
      }
      // 同会话重武装（唤醒重试/事件滑动）：本 timer 已被新 timer 取代 → 旧轮残留，不收割。
      if (current.timer !== timer) {
        return;
      }
      void this.reapSilenceDeadline({
        key,
        scope,
        agentId,
        sessionId,
        workerId,
        teamMemberId,
      });
    }, this.silentSessionWakeMs);
    timer.unref?.();
    const entry: PendingDispatch = {
      scope,
      agentId,
      instanceId: teamMemberId,
      sessionId,
      workerId,
      timer,
      dispatchedAt,
      deadlineAt,
      activitySeen,
    };
    this.pending.set(key, entry);
    this.pendingBySession.set(sessionId, key);
    // todo-9：同 deadline 经 TriggerService 落 durable 行（setTimeout 重启即丢，
    // 此行重启后仍到期触发 handleSilenceTrigger）。
    void this.scheduleSilenceTrigger(entry, key, deadlineAt);
    return dispatchedAt;
  }

  /**
   * 事件滑动重武装（仅内存 timer，不落 durable 行——事件高频，避免每事件一次 DB 写）：
   * 窗口推到 now + silentSessionWakeMs，deadlineAt 同步推进，activitySeen 置位
   * （空闲判死不再否决该会话）。旧 durable 行到期时 handler 见 deadlineAt > dueAt
   * 会自我顺延（见 handleSilenceTrigger），故事件路径无需碰 DB。
   */
  private rearmSilenceWatchdogBySession(sessionId: string): void {
    if (this.silentSessionWakeMs <= 0) {
      return;
    }
    const key = this.pendingBySession.get(sessionId);
    if (key === undefined) {
      return;
    }
    const entry = this.pending.get(key);
    if (!entry || entry.sessionId !== sessionId) {
      return;
    }
    clearTimeout(entry.timer);
    const deadlineAt = Date.now() + this.silentSessionWakeMs;
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      if (!current || current.sessionId !== sessionId) {
        return;
      }
      if (current.timer !== timer) {
        return;
      }
      void this.reapSilenceDeadline({
        key,
        scope: entry.scope,
        agentId: entry.agentId,
        sessionId,
        workerId: entry.workerId,
        teamMemberId: entry.instanceId,
      });
    }, this.silentSessionWakeMs);
    timer.unref?.();
    entry.timer = timer;
    entry.deadlineAt = deadlineAt;
    entry.activitySeen = true;
  }

  /**
   * 阻塞式 MCP 调用（`secret_command` 等待敏感值填写/命令执行期）的保活入口：
   * 由 platform-mcp 阻塞处理器每 60s 调用一次，重臂
   * ① 内存静默 watchdog（滑动窗口，防 600s 无回流事件被判死/唤醒）；
   * ② durable TriggerService deadline（事件高频路径不落 durable，此处是唯一需要
   *    显式重臂的低频路径：新行落库后取消旧行，防旧行到期误收割）；
   * ③ DB 活动列（空闲判死计时）。
   *
   * 会话已终态/判败/不在本进程监控（无 pending）→ 仅刷新活动列，不复活 watchdog；
   * durable/DB 失败沿用既有 best-effort 语义（warn 不抛，内存窗口照常生效）。
   */
  async keepAliveSession(sessionId: string): Promise<void> {
    if (!sessionId) {
      return;
    }
    this.rearmSilenceWatchdogBySession(sessionId);
    void this.persistSessionActivity(sessionId);
    if (!this.triggers) {
      return;
    }
    const key = this.pendingBySession.get(sessionId);
    if (key === undefined) {
      return;
    }
    const entry = this.pending.get(key);
    if (!entry || entry.sessionId !== sessionId) {
      return;
    }
    const staleDedupKey = entry.triggerDedupKey;
    await this.scheduleSilenceTrigger(entry, key, entry.deadlineAt);
    void this.cancelSilenceTrigger(
      staleDedupKey,
      '阻塞工具保活，静默窗口已顺延',
    );
  }

  /**
   * 静默 deadline 收割（内存 timer 与 durable trigger 共用同一行为，async）：
   * ① 心跳快速失败——先查 worker：已 offline（或行缺失）→ 立即走失败路径，
   *    **不**调 tryAutoRestart（离线 worker 唤醒无意义，探活归心跳路径）；
   * ② 在线且静默未达唤醒上限 → 计数 +1、重武装全新窗口（内存 timer + durable 行）
   *    并经既有 tryAutoRestart 唤醒（fire-and-forget，失败只记日志）；不刷新
   *    DB 活动列（唤醒≠活动，空闲判死只认真实事件）；
   * ③ 在线但达到上限仍静默 → 失败路径：pending 删除 + failedSessions 标记 +
   *    活跃执行注销 + 追踪退出 + emitError + 广播 agent.error
   *    （silent_session_timeout，文案声明心跳正常 + 唤醒次数耗尽）。
   */
  private async reapSilenceDeadline(args: {
    key?: string;
    scope: string;
    agentId: string;
    sessionId: string;
    workerId: string;
    teamMemberId: string;
  }): Promise<void> {
    const { key, scope, agentId, sessionId, workerId, teamMemberId } = args;
    if (!this.watchdogAuditOnly) {
      await this.reapSilenceDeadlineLegacy(args);
      return;
    }
    // 已判败（空闲/前次收割）→ 清残余 pending，不重复审计。
    if (this.failedSessions.has(sessionId)) {
      if (key !== undefined) {
        this.pending.delete(key);
      }
      this.pendingBySession.delete(sessionId);
      return;
    }
    // 审计模式：静默只记录异常日志/指标，不主动唤醒、不判死、不通知。
    // 重新武装窗口以便持续静默时每个窗口留一条审计；会话恢复事件/终态会清零。
    runtimeMetrics.incCounter(
      'vteam_watchdog_events_total',
      '会话看门狗事件次数（按类型）',
      { kind: 'silent_audit' },
    );
    this.logger.warn(
      `agent ${agentId} 事件静默超过 ${this.silentSessionWakeMs / 1000}s 无业务回流事件` +
        `（仅记录审计：不自动唤醒、不判死；worker=${workerId} session=${sessionId}）`,
    );
    await this.recordWatchdogAudit({
      action: AUDIT_LOG_ACTIONS.WATCHDOG_SILENT_SESSION,
      sessionId,
      summary: `agent ${agentId} 事件静默超过 ${this.silentSessionWakeMs / 1000}s 无业务回流事件（仅记录审计）`,
      metadata: {
        sessionId,
        agentId,
        workerId,
        teamMemberId,
        scope,
        silentSessionWakeMs: this.silentSessionWakeMs,
      },
    });
    this.armSilenceWatchdog({
      scope,
      agentId,
      sessionId,
      workerId,
      teamMemberId,
    });
  }

  /**
   * 静默 deadline 落 durable 行（one-shot，due = 入参 dueAt）。
   * kind 复用 SESSION_IDLE_SCAN（白名单内唯一的会话存活类 kind，
   * 不新增 kind 即不 churn 白名单与 REST source 映射），payload.reason 作鉴别。
   * dedupKey per-dispatch 唯一（schedule 对既有 dedupKey 是幂等直返，
   * 同会话多轮分派必须各有新行，旧行由 cancel 显式取消）。
   * 全程 best-effort：失败只记 warn，内存 timer 照常生效。
   */
  private async scheduleSilenceTrigger(
    entry: PendingDispatch,
    key: string,
    dueAt: number,
  ): Promise<void> {
    if (!this.triggers) {
      return;
    }
    const dedupKey = buildTriggerDedupKey(
      TRIGGER_KIND.SESSION_IDLE_SCAN,
      key,
      `${entry.sessionId}:silent-session:${dueAt}:${Math.floor(Math.random() * 1_000_000)}`,
    );
    const payload: SilentSessionTriggerPayload = {
      reason: 'silent-session',
      scope: entry.scope,
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      workerId: entry.workerId,
      teamMemberId: entry.instanceId,
      dispatchedAt: entry.dispatchedAt,
      dueAt,
    };
    try {
      await this.triggers.schedule(
        TRIGGER_KIND.SESSION_IDLE_SCAN,
        new Date(dueAt),
        payload,
        dedupKey,
      );
      // 仅落库成功才挂载到内存条目（clear 路径凭此取消；调度失败则无行可取消）；
      // 且仅挂载到同世代条目——唤醒重试的旧 schedule 迟到 resolve 不得覆盖新窗口的 key。
      const current = this.pending.get(key);
      if (
        current &&
        current.sessionId === entry.sessionId &&
        current.dispatchedAt === entry.dispatchedAt
      ) {
        current.triggerDedupKey = dedupKey;
      }
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `静默 deadline durable 行落库失败（仅内存 watchdog 生效） session=${entry.sessionId}: ${this.describeError(err)}`,
      );
    }
  }

  /** 终态清除/重注册时取消 durable deadline（无行/已终态时 cancel 抛错→吞掉记 warn）。 */
  private async cancelSilenceTrigger(
    dedupKey: string | undefined,
    reason = '静默等待已结束',
  ): Promise<void> {
    if (!this.triggers || !dedupKey) {
      return;
    }
    try {
      await this.triggers.cancel(dedupKey, reason);
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `静默 deadline durable 行取消失败（忽略） ${dedupKey}: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * durable 静默 deadline 到期处理（TriggerService SESSION_IDLE_SCAN handler）。
   * - 非本载荷（reason 缺失/它用）→ no-op，{done:true}（同 kind 共存不互伤）。
   * - 已标记失败 → {done:true}（内存 timer 已收割，不重复广播）。
   * - pendingBySession 仍命中（本进程监控中）：
   *   · 世代号防御：dispatchedAt 不匹配（被重武装取代的旧行迟到 firing）→ 跳过；
   *   · deadlineAt > dueAt（事件已把窗口滑到本行之后）→ 本行过期：顺延 durable 行
   *     到当前 deadlineAt（不收割、不动内存 timer），{done:true}；
   *   · 否则窗口真到期 → 清 timer + reapSilenceDeadline（唤醒重试/失败）。
   * - 命中缺席（重启后内存全空）→ DB 侧判定：行缺失/非 running → 跳过；
   *   base = max(dispatchedAt, DB 活动列)，base + 窗口 > now → 窗口未到（活动把
   *   窗口滑后过本行 due）→ 顺延 durable 行不收割；已到期 → 同走 reap（重启后唤醒
   *   上限从 0 起算），DB 异常时 fail-open 跳过。
   */
  private async handleSilenceTrigger(
    trigger: TriggerFireContext,
  ): Promise<TriggerOutcome> {
    const payload = trigger?.payload;
    if (!isSilenceTriggerPayload(payload)) {
      return { done: true };
    }
    const { scope, agentId, sessionId, workerId, teamMemberId, dispatchedAt } =
      payload;
    if (this.failedSessions.has(sessionId)) {
      return { done: true };
    }
    const key = this.pendingBySession.get(sessionId);
    if (key !== undefined) {
      const current = this.pending.get(key);
      if (!current || current.sessionId !== sessionId) {
        return { done: true };
      }
      // 世代号防御：本行是被重武装取代的旧行（迟到 firing）→ 不收割新一轮。
      if (current.dispatchedAt !== dispatchedAt) {
        return { done: true };
      }
      // 滑动防御：事件已把窗口推到本行之后 → 本行过期，顺延 durable 行，内存 timer 不动。
      if (current.deadlineAt > payload.dueAt) {
        const staleDedupKey = current.triggerDedupKey;
        await this.scheduleSilenceTrigger(current, key, current.deadlineAt);
        void this.cancelSilenceTrigger(
          staleDedupKey,
          '会话有新活动，静默窗口已顺延',
        );
        return { done: true };
      }
      clearTimeout(current.timer);
      const dedupKey = current.triggerDedupKey;
      await this.reapSilenceDeadline({
        key,
        scope,
        agentId,
        sessionId,
        workerId,
        teamMemberId,
      });
      // 本行正 firing（claim 后回调中），cancel 只影响他行；仍调用以幂等语义兜底。
      void this.cancelSilenceTrigger(
        dedupKey,
        '静默 deadline 已收割（唤醒重试）',
      );
      return { done: true };
    }
    let row: { status: unknown; lastActivityAt: unknown } | null;
    try {
      row = (await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { status: true, lastActivityAt: true },
      })) as { status: unknown; lastActivityAt: unknown } | null;
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `静默 deadline 重启判定读会话失败（fail-open 跳过） session=${sessionId}: ${this.describeError(err)}`,
      );
      return { done: true };
    }
    if (!row || row.status !== SESSION_STATUS.running) {
      return { done: true };
    }
    const activityAt =
      row.lastActivityAt instanceof Date
        ? row.lastActivityAt.getTime()
        : dispatchedAt;
    const base = Math.max(dispatchedAt, activityAt);
    const windowEnd = base + this.silentSessionWakeMs;
    if (windowEnd > Date.now()) {
      // 事件把窗口滑到本行之后（重启后内存全空）→ 顺延 durable 行，不收割。
      if (this.triggers) {
        try {
          const dedupKey = buildTriggerDedupKey(
            TRIGGER_KIND.SESSION_IDLE_SCAN,
            `${scope}:${agentId}`,
            `${sessionId}:silent-session:${windowEnd}:${Math.floor(Math.random() * 1_000_000)}`,
          );
          await this.triggers.schedule(
            TRIGGER_KIND.SESSION_IDLE_SCAN,
            new Date(windowEnd),
            {
              reason: 'silent-session',
              scope,
              agentId,
              sessionId,
              workerId,
              teamMemberId,
              dispatchedAt,
              dueAt: windowEnd,
            } satisfies SilentSessionTriggerPayload,
            dedupKey,
          );
        } catch (err) {
          void err; // 故意忽略：降级路径，错误原因不改变语义
          this.logger.warn(
            `静默 deadline 顺延行落库失败（fail-open 跳过） session=${sessionId}: ${this.describeError(err)}`,
          );
        }
      }
      return { done: true };
    }
    await this.reapSilenceDeadline({
      scope,
      agentId,
      sessionId,
      workerId,
      teamMemberId,
    });
    return { done: true };
  }

  /**
   * 双写 DB 侧：尽力而为，失败只记 warn 永不抛错（dispatch 主链路不受 DB 抖动影响）。
   */
  private async persistSessionActivity(
    sessionId: string,
    at?: Date,
  ): Promise<void> {
    try {
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { lastActivityAt: at ?? new Date() },
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `session ${sessionId} 活动时间回写失败（fail-open，DB 扫描继续）: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * ingress 活动事件通知处理（onSessionActivity 回调）：
   * - 终态（task.completed / session 非 running / agent.status=error）→ 本轮结束：
   *   清除静默 watchdog + 复零唤醒计数（生命周期=完成/判败/换会话）；
   * - 非终态事件（delta / agent.status 非 error / session.updated(running)）→
   *   **滑动重武装**：窗口推到 now + silentSessionWakeMs（只重置内存 timer/deadlineAt，
   *   不落 durable 行），activitySeen 置位（空闲判死不再否决）；唤醒计数不清；
   * - 非终态同时刷新 DB 活动列（空闲判死计时）。
   */
  private handleSessionActivity(payload: SessionActivityPayload): void {
    const { sessionId } = payload;
    if (!sessionId) {
      return;
    }
    this.idleAuditLogged.delete(sessionId);
    const terminal =
      payload.type === 'task.completed' ||
      (payload.type === 'session.updated' &&
        !!payload.status &&
        payload.status !== SESSION_STATUS.running) ||
      (payload.type === 'agent.status' && payload.status === 'error');
    if (terminal) {
      this.clearPendingWatchdogBySession(sessionId);
      this.clearDispatchSnapshotBySession(sessionId);
    } else {
      this.rearmSilenceWatchdogBySession(sessionId);
    }
    if (
      payload.type === 'task.completed' ||
      (payload.type === 'session.updated' &&
        payload.status &&
        payload.status !== SESSION_STATUS.running)
    ) {
      return;
    }
    // is_7：首个非终态活动 = 会话存活/首字成功，快照使命达成（防重放循环）。
    this.clearDispatchSnapshotBySession(sessionId);
    void this.persistSessionActivity(sessionId);
  }

  /** 启动空闲判死扫描（0 表示禁用，按需求已禁杀死长任务；构造时常驻启动 + watchdog 惰性兜底） */
  private startIdleScan(): void {
    if (this.agentIdleTimeoutMs <= 0) {
      return;
    }
    if (this.idleScanTimer) {
      return;
    }
    this.idleScanTimer = setInterval(() => {
      void this.scanIdleSessions().catch((err: unknown) =>
        this.logger.error(`空闲判死扫描失败: ${this.describeError(err)}`),
      );
    }, IDLE_SCAN_INTERVAL_MS);
    this.idleScanTimer.unref?.();
  }

  /**
   * 启动僵尸 running 收敛扫描（**无条件启用**，不看 `agentIdleTimeoutMs`）。
   *
   * 为什么必须独立且默认开：`scanIdleSessions` 被 `AGENT_IDLE_TIMEOUT_MS` 门控
   * （缺省 0 = 整个扫描 return），而那条路径的语义是**判死**（failed + 公告 + 拉起）。
   * 「已正常结束但 idle 回传丢失」的会话不该被判死，却也不能永久卡在 running——
   * 线上 vteam.ketaops.cc 的 `s_0000000058` 就是这样卡了 29 小时的
   * （最后一条 agent 消息 11-19 03:01，status 至今 running）。
   *
   * 收敛只需一次 UPDATE，开销远低于判死路径，可以放心常驻。
   */
  private startStaleConverge(): void {
    if (this.staleConvergeTimer) {
      return;
    }
    const converger = new StaleSessionConverger({
      prisma: this.prisma as unknown as StaleSessionConvergerOptions['prisma'],
      logger: {
        log: (message: string) => this.logger.log(message),
        warn: (message: string) => this.logger.warn(message),
      },
    });
    this.staleConvergeTimer = setInterval(() => {
      void converger
        .converge()
        .catch((err: unknown) =>
          this.logger.error(`僵尸会话收敛失败: ${this.describeError(err)}`),
        );
    }, STALE_CONVERGE_INTERVAL_MS);
    this.staleConvergeTimer.unref?.();
  }

  /**
   * 空闲判死扫描：从 DB 检出超时会话，跳过仍等首事件（pending 且 activitySeen=false）
   * 的会话——滑动窗口已接管其无事件检测；已见事件的会话即便 watchdog 仍挂着（滑动
   * 重武装不清 pending）也照常参与判死；超 AGENT_IDLE_TIMEOUT_MS 无活动 → 查
   * Session.status，仅 running 判死（failed + emitError + 广播 agent.error）；
   * 非 running（idle/完成/冻结）→ 退出追踪不判死（防误杀）。
   * DB 侧谓词同时覆盖非空活动列与 NULL 活动列（NULL 回退 updatedAt）；本进程内
   * 正处首字等待的会话（pending 且 activitySeen=false）一律否决，不判死。
   */
  private async scanIdleSessions(): Promise<void> {
    if (this.agentIdleTimeoutMs <= 0) {
      return;
    }
    const now = Date.now();
    const stale: string[] = [];
    // DB 侧检出：活动列为 NULL 时回退到 Session.updatedAt（@updatedAt，
    // 自动反映最后写入），避免新建/持久化失败的 running 会话因 NULL 比较而永久逃逸。
    try {
      const cutoff = new Date(now - this.agentIdleTimeoutMs);
      const dbStale = await this.prisma.session.findMany({
        where: {
          status: SESSION_STATUS.running,
          OR: [
            { lastActivityAt: { lt: cutoff } },
            { lastActivityAt: null, updatedAt: { lt: cutoff } },
          ],
        },
        select: { id: true },
        take: 100,
      });
      for (const row of dbStale ?? []) {
        if (this.isPendingFirstEventWait(row.id)) {
          continue;
        }
        stale.push(row.id);
      }
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `空闲判死 DB 检出失败（fail-open，扫描继续）: ${this.describeError(err)}`,
      );
    }
    for (const sessionId of stale) {
      await this.markSessionIdleDead(sessionId);
    }
  }

  /** 空闲判死否决：会话 watchdog 仍在且未见过任何回流事件（首事件等待中，滑动窗口接管）→ 不判死。 */
  private isPendingFirstEventWait(sessionId: string): boolean {
    const key = this.pendingBySession.get(sessionId);
    if (key === undefined) {
      return false;
    }
    const entry = this.pending.get(key);
    return (
      entry !== undefined &&
      entry.sessionId === sessionId &&
      !entry.activitySeen
    );
  }

  /**
   * 读取会话的最近活动时间（epoch ms）。DB 的 last_activity_at 是 wall-clock
   * SESSION-scoped；NULL 时以 Session.updatedAt 回退，冷却判断保持保守。
   */
  public async getSessionLastActivityAt(
    sessionId: string,
  ): Promise<number | undefined> {
    const row = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { lastActivityAt: true, updatedAt: true },
    });
    const activityAt = row?.lastActivityAt ?? row?.updatedAt;
    return activityAt?.getTime();
  }

  public isSessionPending(sessionId: string): boolean {
    return this.pendingBySession.has(sessionId);
  }

  /** 看门狗审计落库（best-effort；后台定时器无请求上下文时显式解析会话所属空间）。 */
  private async recordWatchdogAudit(input: {
    action: string;
    sessionId: string;
    workspaceId?: string;
    summary: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    if (!this.auditLogs) {
      return;
    }
    let workspaceId = input.workspaceId;
    if (!workspaceId) {
      try {
        const row = (await (this.prisma as any).session.findUnique({
          where: { id: input.sessionId },
          select: { workspaceId: true },
        })) as { workspaceId?: string } | null;
        workspaceId = row?.workspaceId;
      } catch {
        workspaceId = undefined;
      }
    }
    await this.auditLogs.recordBestEffort({
      workspaceId,
      category: 'session_watchdog',
      action: input.action,
      severity: 'warning',
      actorType: 'system',
      actorId: 'worker-dispatcher',
      target: `session:${input.sessionId}`,
      summary: input.summary,
      metadata: input.metadata,
    });
  }

  // ------------------------------------------------------------------
  // 旧行为（WATCHDOG_AUDIT_ONLY=false 回退路径）
  // ------------------------------------------------------------------

  private async reapSilenceDeadlineLegacy(args: {
    key?: string;
    scope: string;
    agentId: string;
    sessionId: string;
    workerId: string;
    teamMemberId: string;
  }): Promise<void> {
    const { key, scope, agentId, sessionId, workerId, teamMemberId } = args;
    // scope 恒 `team:<teamId>`（toExecutionScope）；截取回 teamId 供回执收口用。
    const teamId = scope.startsWith('team:') ? scope.slice(5) : null;
    // 已判败（空闲判死/轮询快速失败/前次收割）→ 清残余 pending，不重复广播。
    if (this.failedSessions.has(sessionId)) {
      if (key !== undefined) {
        this.pending.delete(key);
      }
      this.pendingBySession.delete(sessionId);
      return;
    }
    const fail = async (error: string): Promise<void> => {
      runtimeMetrics.incCounter(
        'vteam_watchdog_events_total',
        '会话看门狗事件次数（按类型）',
        { kind: 'silent_failure' },
      );
      if (key !== undefined) {
        this.pending.delete(key);
      }
      this.pendingBySession.delete(sessionId);
      this.silentWakeAttempts.delete(sessionId);
      // F2 MINOR：超时标记失败会话——迟到的回流（ingress/轮询）跳过落库仅记日志
      this.failedSessions.add(sessionId);
      this.unregisterExecution(workerId, scope, teamMemberId);
      // 履职收口（v1.0.3 D2）：静默判败同样结清该成员名下 fan-out 回执
      //（fire-and-forget；settleReceiptsOnDutyEnd 自吞异常，不重复 catch）。
      if (teamId) {
        void this.settleReceiptsOnDutyEnd(teamId, teamMemberId);
      }
      // 异常终止通知（缺陷 5）：静默判败此前只有 SSE agent.error（不落库、用户看不到），
      // 平台表面只剩一个静默的 failed 状态 → 主动落一条带原因与 sessionId 的群聊通知。
      if (teamId) {
        await this.publishTerminationNotice({
          sessionId,
          teamId,
          teamMemberId,
          agentId,
          reason: error,
          reasonType: 'silent_session_timeout',
        });
      }
      this.logger.error(`agent ${agentId} ${error}`);
      this.emitError({ taskId: scope, agentId, error });
      void this.broadcastAgentError({
        taskId: scope,
        agentId,
        sessionId,
        level: 'retry',
        errorType: 'silent_session_timeout',
        message: error,
      });
    };
    // ① 心跳快速失败：探活走心跳路径（WORKER_HEARTBEAT_INTERVAL_MS=10s / 30s 判离线）。
    let workerRow: { status?: string } | null = null;
    let workerLookupFailed = false;
    try {
      workerRow = await this.prisma.worker.findUnique({
        where: { id: workerId },
        select: { status: true },
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `worker ${workerId} 心跳状态查询失败（fail-open 按在线继续）: ${this.describeError(err)}`,
      );
      workerLookupFailed = true;
    }
    if (
      !workerLookupFailed &&
      (!workerRow || workerRow.status === WORKER_STATUS.OFFLINE)
    ) {
      await fail(
        `agent 无响应（${this.silentSessionWakeMs / 1000}s 无事件回流，worker 心跳已离线），不再唤醒直接失败，请检查 worker 状态`,
      );
      return;
    }
    const attempts = this.silentWakeAttempts.get(sessionId) ?? 0;
    if (attempts < MAX_SILENT_WAKE_ATTEMPTS) {
      runtimeMetrics.incCounter(
        'vteam_watchdog_events_total',
        '会话看门狗事件次数（按类型）',
        { kind: 'silent_wake' },
      );
      this.silentWakeAttempts.set(sessionId, attempts + 1);
      this.armSilenceWatchdog({
        scope,
        agentId,
        sessionId,
        workerId,
        teamMemberId,
      });
      this.logger.warn(
        `agent ${agentId} 事件静默（第 ${attempts + 1}/${MAX_SILENT_WAKE_ATTEMPTS} 次自动唤醒） session=${sessionId}`,
      );
      void this.attemptSilenceWake(sessionId).catch((err: unknown) =>
        this.logger.error(
          `事件静默唤醒失败 session=${sessionId}: ${this.describeError(err)}`,
        ),
      );
      return;
    }
    await fail(
      `agent 无响应（${this.silentSessionWakeMs / 1000}s 无事件回流，worker 心跳正常），已尝试 ${MAX_SILENT_WAKE_ATTEMPTS} 次自动唤醒仍未恢复，请稍后重试或检查 worker 状态`,
    );
  }

  /**
   * 事件静默唤醒（fire-and-forget）：按平台会话主键解析归属任务/团队/成员（与空闲判死
   * markSessionIdleDead 同一口径）后经既有 tryAutoRestart 走 dispatchAgentMention
   * kind='wake'（【自动恢复】文案复用，不新增唤醒机制）。teamId/teamMemberId 不可解析 →
   * 跳过唤醒（计数与重武装照常）；异常由调用方 catch 记日志，永不外抛。
   */
  private async attemptSilenceWake(sessionId: string): Promise<void> {
    const row = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { taskId: true, teamId: true, teamMemberId: true },
    });
    const teamId = row?.teamId ?? null;
    const teamMemberId = row?.teamMemberId ?? null;
    if (!teamId || !teamMemberId) {
      this.logger.warn(
        `事件静默唤醒跳过：会话 ${sessionId} 无团队归属（重试计数与重武装照常）`,
      );
      return;
    }
    await this.tryAutoRestart(teamId, teamMemberId, row?.taskId ?? null);
  }

  private async markSessionIdleDeadLegacy(sessionId: string): Promise<void> {
    try {
      const row = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: {
          status: true,
          taskId: true,
          teamId: true,
          teamMemberId: true,
          agentId: true,
          workerId: true,
          instanceRef: true,
        },
      });
      if (!row) {
        return;
      }
      if (row.status !== SESSION_STATUS.running) {
        return;
      }
      // 内存否决（todo-7，Oracle 约束）：本进程仍登记该成员为活跃执行 → 正处轮中，
      // 跳过判死（isAgentExecuting 只读复用，语义不变；TTL 30min 到期后否决自动失效）。
      if (row.workerId && row.teamId && row.teamMemberId) {
        const active = this.isAgentExecuting(
          row.workerId,
          toExecutionScope(null, row.teamId),
        );
        if (active !== null && active.has(row.teamMemberId)) {
          this.logger.warn(
            `session ${sessionId} 仍在活跃执行集合中（内存否决），跳过空闲判死`,
          );
          return;
        }
      }
      let forensicsError: string | undefined;
      let forensicsType = 'agent_idle_timeout';
      // abort-before-restart：尸检 getMessages 与中止 abort 共用一次 capabilities 查询。
      let abortRef: WorkerEndpointRef | null = null;
      let abortInstanceRef: string | null = null;
      if (
        row.workerId &&
        row.instanceRef &&
        row.instanceRef !== PENDING_INSTANCE_REF
      ) {
        try {
          const workerRow = await this.prisma.worker.findUnique({
            where: { id: row.workerId },
            select: { capabilities: true },
          });
          if (workerRow) {
            abortRef = {
              id: row.workerId,
              capabilities: workerRow.capabilities,
            };
            // instanceRef 即 opencode ses_ id（非平台 s_ id），原样透传 workerClient。
            abortInstanceRef = row.instanceRef;
            const messages = await this.workerClient.getMessages(
              abortRef,
              row.instanceRef,
            );
            const errText = findError(messages);
            if (errText) {
              forensicsError = errText;
              forensicsType = inferErrorType(errText);
            }
          }
        } catch (err) {
          void err; // 故意忽略：降级路径，错误原因不改变语义
          this.logger.debug(
            `session ${sessionId} 错误尸检失败 worker=${row.workerId}，沿用默认错误类型：${this.describeError(err)}`,
          );
        }
      }
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { status: SESSION_STATUS.failed },
      });
      this.failedSessions.add(sessionId);
      // 判败即解除静默 watchdog（滑动语义下 pending 在事件后仍挂着，不清会残留 timer/durable 行）。
      this.clearPendingWatchdogBySession(sessionId);
      // stop-first：best-effort 中止 worker 侧 stuck 执行，释放槽位并防止迟到完成
      // 事件写入已失败会话；中止失败只记 warn，永不阻断后续恢复链。
      if (abortRef && abortInstanceRef) {
        await this.abortStuckWorkerSession(
          abortRef,
          abortInstanceRef,
          sessionId,
        );
      }
      // Todo10 团队化：键/广播统一走团队 scope（任务仅归因透传给自动恢复门）。
      const teamId = row.teamId ?? null;
      const teamMemberId = row.teamMemberId ?? null;
      const agentId = row.agentId ?? '';
      if (!teamId || !teamMemberId || !agentId) return;
      const scope = toExecutionScope(null, teamId);
      const taskId = row.taskId ?? null;
      // 履职收口（v1.0.3 D2）：空闲判死即履职终点，结清该成员名下 fan-out 回执
      // → settledHook → drain 重查自动复位主 Agent（置于 quota/transient 分支之前，
      // 判死口径统一；永不抛错，不阻断后续恢复链）。
      await this.settleReceiptsOnDutyEnd(teamId, teamMemberId);
      // 异常终止通知（缺陷 5）：空闲判死此前只有 SSE agent.error（不落库），平台表面
      // 只剩一个静默的 idle/failed 状态 → 主动落一条带原因与 sessionId 的群聊通知。
      if (forensicsError && isQuotaError(forensicsType)) {
        const quotaMsg = `agent 额度不足已暂停（${forensicsError}），请补充额度或更换模型后重试`;
        this.logger.error(`session ${sessionId} ${quotaMsg}`);
        await this.publishTerminationNotice({
          sessionId,
          teamId,
          teamMemberId,
          agentId,
          reason: quotaMsg,
          reasonType: 'quota_exceeded',
        });
        this.emitError({ taskId: scope, agentId, error: quotaMsg });
        void this.broadcastAgentError({
          taskId: scope,
          agentId,
          sessionId,
          level: 'message',
          errorType: 'quota_exceeded',
          message: quotaMsg,
        });
        return;
      }
      if (forensicsError) {
        const transientMsg = `agent 意外中断（${forensicsError}），已自动重试`;
        this.logger.warn(`session ${sessionId} ${transientMsg}，尝试自动拉起`);
        await this.publishTerminationNotice({
          sessionId,
          teamId,
          teamMemberId,
          agentId,
          reason: transientMsg,
          reasonType: 'session_error',
        });
        this.emitError({ taskId: scope, agentId, error: transientMsg });
        void this.broadcastAgentError({
          taskId: scope,
          agentId,
          sessionId,
          level: 'retry',
          errorType: forensicsType,
          message: transientMsg,
        });
        void this.tryAutoRestart(teamId, teamMemberId, taskId).catch((e) =>
          this.logger.error(`自动拉起失败: ${this.describeError(e)}`),
        );
        return;
      }
      runtimeMetrics.incCounter(
        'vteam_watchdog_events_total',
        '会话看门狗事件次数（按类型）',
        { kind: 'idle_timeout' },
      );
      const idleMsg = `agent 长时间无活动（超过 ${this.agentIdleTimeoutMs / 60000}min），已判死`;
      this.logger.error(`session ${sessionId} ${idleMsg}`);
      await this.publishTerminationNotice({
        sessionId,
        teamId,
        teamMemberId,
        agentId,
        reason: idleMsg,
        reasonType: 'agent_idle_timeout',
      });
      this.emitError({ taskId: scope, agentId, error: idleMsg });
      void this.broadcastAgentError({
        taskId: scope,
        agentId,
        sessionId,
        level: 'retry',
        errorType: 'agent_idle_timeout',
        message: idleMsg,
      });
      void this.tryAutoRestart(teamId, teamMemberId, taskId).catch((e) =>
        this.logger.error(`自动拉起失败: ${this.describeError(e)}`),
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `session ${sessionId} 空闲判死失败: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * stop-first：空闲判死后 best-effort 中止 worker 侧 stuck 会话。
   * 失败只记 warn、永不抛错，调用方恢复链（失败标记/广播/自动拉起）照常继续。
   */

  private async markSessionIdleDead(sessionId: string): Promise<void> {
    if (!this.watchdogAuditOnly) {
      await this.markSessionIdleDeadLegacy(sessionId);
      return;
    }
    try {
      const row = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { status: true, workspaceId: true },
      });
      if (!row || row.status !== SESSION_STATUS.running) {
        return;
      }
      if (this.idleAuditLogged.has(sessionId)) {
        return;
      }
      this.idleAuditLogged.add(sessionId);
      runtimeMetrics.incCounter(
        'vteam_watchdog_events_total',
        '会话看门狗事件次数（按类型）',
        { kind: 'idle_audit' },
      );
      this.logger.warn(
        `session ${sessionId} 超过 ${this.agentIdleTimeoutMs / 60000}min 无活动` +
          '（仅记录审计：不判死、不中止 worker 会话）',
      );
      await this.recordWatchdogAudit({
        action: AUDIT_LOG_ACTIONS.WATCHDOG_IDLE_TIMEOUT,
        sessionId,
        workspaceId: (row as { workspaceId?: string }).workspaceId,
        summary: `session ${sessionId} 超过 ${this.agentIdleTimeoutMs / 60000}min 无活动（仅记录审计）`,
        metadata: {
          sessionId,
          idleTimeoutMs: this.agentIdleTimeoutMs,
        },
      });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(
        `session ${sessionId} 空闲审计记录失败: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * P6：把 vteam agent 身份解析成 **DSH preset id**。
   *
   * 规则（与 worker 侧 `VTEAM_BUILTIN_ROLES` 对齐）：
   * - 内置角色：`vteam-<agentKey>`（如 `vteam-developer`）—— vteam 的 agentKey 就是
   *   这个命名空间，与 preset roster 的 id 逐字一致；
   * - 自定义/未知 Agent：退回 `vteam-product`（默认 preset，保证不因缺定义而失败）。
   *
   * @param agentId - vteam Agent id（诊断用）。
   * @param agentKey - DB 的 agent_key 列（可能是 null）。
   */
  private resolveAgentPresetId(
    agentId: string,
    agentKey: string | null | undefined,
  ): string {
    if (typeof agentKey === 'string' && agentKey.trim() !== '') {
      const preset = agentKey.trim();
      // 内置命名空间直接用；自定义 Agent 的名字也作为 preset id 传给 worker
      // （worker 侧运行时注册会按需创建该 preset，见 vendored session/create）
      return preset;
    }
    void agentId;
    return 'vteam-product';
  }

  private async abortStuckWorkerSession(
    workerRef: WorkerEndpointRef,
    instanceRef: string,
    sessionId: string,
  ): Promise<void> {
    try {
      await this.workerClient.abort(workerRef, instanceRef);
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `session ${sessionId} 中止 worker 会话 ${instanceRef} 失败，按已失败继续恢复: ${this.describeError(err)}`,
      );
    }
  }

  /**
   * 自动拉起（Todo10 团队化）：频道经 resolveTeamChannel 团队定位，目标为成员
   * tmm_ 直调 dispatchAgentMention；任务仅归因（进度门 + prompt 上下文）。
   *
   * 恢复门槛（2026-09-23 放宽，与 dispatchAgentMention 对 wake 的终态门禁同口径）：
   * - **只挡终态**（completed/archived）——非终态一律允许恢复。原 `!== 'in_progress'`
   *   会把 pending_review 这类「任务尚未结束」的卡死会话挡在自动恢复之外；
   * - **taskId 可缺省**（纯团队直聊）——dispatchAgentMention 支持团队维度直传，且唤醒
   *   文本（buildWakeText）/快照键（dispatchSnapshotKey）/频道定位（resolveTeamChannel）
   *   都只依赖 teamId+teamMemberId，不需要任务上下文；
   * - 未知 channel → 跳过不抛错（dispatch 必须有落点）。
   *
   * is_7：唤醒文本优先重放原始分派快照（有快照 → 通用语 +【原始任务重放】段；
   * 无/过期快照 → 通用语回退，字节与引入前一致）。
   */
  private async tryAutoRestart(
    teamId: string,
    teamMemberId: string,
    taskId: string | null,
  ): Promise<void> {
    if (taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true },
      });
      if (!task) return;
      if (task.status === 'completed' || task.status === 'archived') return;
    }
    const channel = await this.resolveTeamChannel(teamId, teamMemberId);
    if (!channel) return;
    await this.dispatchAgentMention({
      taskId: taskId ?? null,
      teamId,
      channelId: channel.id,
      text: this.buildWakeText(teamId, teamMemberId),
      targetInstanceId: teamMemberId,
      kind: 'wake',
    });
  }

  /**
   * is_7 快照存取（与 pending 同内存语义）：
   * save（dispatch 202 受理后）→ peek（恢复重放，只读不消费）→ clear（首字活动/
   * 完成落库后，防重放循环）。wake 重放文本自身永不覆盖快照（以通用语开头即跳过）。
   */
  private saveDispatchSnapshot(snap: DispatchSnapshot): void {
    if (!snap.teamId || !snap.teamMemberId || !snap.text) {
      return;
    }
    if (snap.text.startsWith(FALLBACK_WAKE_TEXT)) {
      return;
    }
    const key = dispatchSnapshotKey(snap.teamId, snap.teamMemberId);
    this.dispatchSnapshots.set(key, { ...snap, createdAt: Date.now() });
  }

  private peekDispatchSnapshot(
    teamId: string,
    teamMemberId: string,
  ): DispatchSnapshot | undefined {
    const key = dispatchSnapshotKey(teamId, teamMemberId);
    const snap = this.dispatchSnapshots.get(key);
    if (!snap) {
      return undefined;
    }
    if (Date.now() - snap.createdAt > DISPATCH_SNAPSHOT_TTL_MS) {
      this.dispatchSnapshots.delete(key);
      return undefined;
    }
    return snap;
  }

  private clearDispatchSnapshotBySession(sessionId: string): void {
    const key = this.snapshotSessionIndex.get(sessionId);
    if (key !== undefined) {
      this.dispatchSnapshots.delete(key);
      this.snapshotSessionIndex.delete(sessionId);
    }
  }

  private buildWakeText(teamId: string, teamMemberId: string): string {
    const snap = this.peekDispatchSnapshot(teamId, teamMemberId);
    if (!snap) {
      return FALLBACK_WAKE_TEXT;
    }
    return `${FALLBACK_WAKE_TEXT}，继续执行以下原始任务：\n\n【原始任务重放】${snap.text}`;
  }

  // ------------------------------------------------------------------
  // F3 辅助（增量 poll / 工作目录）
  // ------------------------------------------------------------------

  /** F3 MAJOR-1：消息列表中 cursor（消息 id）之后的子集；cursor 为空 → 全量；
   *  cursor 不在列表（游标丢失/会话重建异常）→ 全量（正常流程不出现，防漏检）。 */
  private messagesAfter(messages: unknown[], cursor: string | null): unknown[] {
    if (!cursor) {
      return messages;
    }
    const idx = (messages as PollMessageShape[]).findIndex(
      (m) => m.info?.id === cursor,
    );
    if (idx < 0) {
      return messages;
    }
    return messages.slice(idx + 1);
  }

  /** F3 MAJOR-1：消息列表最后一条带 id 的消息 id（增量 poll 游标记录用）；无 id → null。 */
  private lastMessageId(messages: unknown[]): string | null {
    const list = messages as PollMessageShape[];
    for (let i = list.length - 1; i >= 0; i--) {
      const id = list[i].info?.id;
      if (id) {
        return id;
      }
    }
    return null;
  }

  /**
   * F3 MAJOR-1 残留修复：兜底基线消息 id——最后一条**非空 assistant 占位**消息 id。
   * 下发 prompt 后驱动端为本次回复创建 assistant 占位消息（parts=[]，未填充）；若基线
   * 取到它 → messagesAfter(cursor) 永空 → 永不命中 step-finish（m_37 超时根因）。兜底
   * 路径（前置基线失败后首轮自取）跳过占位，基线落在本次 user prompt（或更早）上；
   * 无消息/全为占位 → null（messagesAfter(null) 返回全部）。
   */
  private baselineId(messages: unknown[]): string | null {
    const list = messages as PollMessageShape[];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      const id = m.info?.id;
      if (!id) {
        continue;
      }
      if (m.info?.role === 'assistant' && (m.parts ?? []).length === 0) {
        continue;
      }
      return id;
    }
    return null;
  }

  /** F3 MINOR-3：消息列表是否含 assistant 非 synthetic text part（首字出现判定）。 */
  private hasTextPart(messages: unknown[]): boolean {
    return (messages as PollMessageShape[]).some(
      (m) =>
        m.info?.role === 'assistant' &&
        (m.parts ?? []).some((p) => p.type === 'text' && !p.synthetic),
    );
  }

  /** F3 MINOR-3：任务级工作目录（默认空间 `<根>/tasks/<taskId>`；其它空间加 spaces 段），mkdir -p。 */
  private async ensureTaskWorkDir(
    taskId: string,
    workspaceId?: string,
  ): Promise<string> {
    const dir = taskDirOf(this.taskWorkDirRoot, taskId, workspaceId);
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `任务工作目录创建失败 dir=${dir}（best-effort，仍返回路径）: ${(err as Error)?.message ?? err}`,
      );
    }
    return dir;
  }

  /** team-mode 团队工作目录（默认空间 `<根>/teams/<teamId>`；其它空间加 spaces 段），mkdir -p。 */
  private async ensureTeamWorkDir(
    teamId: string,
    workspaceId?: string,
  ): Promise<string> {
    const dir = teamDirOf(this.taskWorkDirRoot, teamId, workspaceId);
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `team-mode 工作目录创建失败 dir=${dir}（best-effort，仍返回路径）: ${(err as Error)?.message ?? err}`,
      );
    }
    return dir;
  }

  /**
   * 执行工作目录（任务隔离保留）：taskId 非空 → <根>/tasks/<taskId>（同任务
   * 多成员共享任务目录，随任务 FIFO 流转）；taskId 为空 → <根>/teams/<teamId>
   * （团队直聊回退）。mkdir -p 保证存在后返回。
   */
  private async resolveAgentWorkDir(
    taskId: string,
    teamId?: string | null,
  ): Promise<string> {
    // M2：按任务/团队归属空间解析目录（默认空间保持历史布局；非默认空间加 spaces 段）。
    // task/team 行的 workspaceId 是权威归属（findUnique 不走租户自动过滤）。
    let workspaceId: string | undefined;
    if (taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { workspaceId: true },
      });
      workspaceId = task?.workspaceId ?? undefined;
      return this.ensureTaskWorkDir(taskId, workspaceId);
    }
    if (teamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { workspaceId: true },
      });
      workspaceId = team?.workspaceId ?? undefined;
    }
    return this.ensureTeamWorkDir(teamId ?? '', workspaceId);
  }

  /**
   * 图片扩展名 → MIME（与 web IMAGE_EXTS 的图片集对齐：png/jpg/jpeg/gif/webp）。
   * 其余扩展名一律 `application/octet-stream`——控制面不预设类型白名单（uploads 允许
   * 任意扩展名），能否解析交给模型侧判断。
   */
  private static readonly IMAGE_ATTACHMENT_MIME: Readonly<
    Record<string, string>
  > = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
  };

  /** 扩展名 → 下发用 MIME：图片走 image/*（进模型视觉），其余按二进制流下发。 */
  private static attachmentMimeOf(ext: string): string {
    return (
      WorkerDispatcher.IMAGE_ATTACHMENT_MIME[ext] ?? 'application/octet-stream'
    );
  }

  /**
   * 触发消息的**全部附件** → 执行附件引用 + prompt 指针（多附件 UX-10 的最后一公里）。
   *
   * 读取统一经 `normalizeMessageAttachments`：`messages.attachments` Json 列优先，
   * 缺失时回退旧三字段单元素（2026-11-05 之前的历史行）。
   *
   * 下发策略：
   * - **只下发 `/uploads/` 引用**（控制面自己托管的文件）：外链 http(s)/file:// 等一律
   *   跳过，保持既有安全边界（worker 侧还会再校验同源）。
   * - 图片（png/jpg/jpeg/gif/webp）→ `image/*`，worker 落盘后进模型视觉上下文；
   * - 其余（pdf/zip/docx/…）→ `application/octet-stream`，worker 落盘到执行目录
   *   `attachments/`，由模型自行解压/解析/读取。
   * - 指针逐条追加进 prompt：图片「已放入上下文请查看」；非图片给出落盘位置与
   *   「无法处理时如实告知用户」，避免模型对看不见的文件编造内容。
   *
   * 无附件 / 无 /uploads 引用 / 查询失败 → 返回 null，调用方保持纯文本分派（不抛错）。
   */
  private async resolveMessageAttachments(
    messageId: string,
  ): Promise<{ attachments: ExecuteAttachment[]; pointer: string } | null> {
    try {
      const row = await this.prisma.message.findUnique({
        where: { id: messageId },
        select: {
          // 新链路唯一真相 + 旧三字段兼容投影（normalizeMessageAttachments 统一归一）
          attachments: true,
          attachmentUrl: true,
          attachmentName: true,
          attachmentType: true,
        },
      });
      const list = row ? normalizeMessageAttachments(row) : [];
      if (list.length === 0) return null;
      const attachments: ExecuteAttachment[] = [];
      const pointers: string[] = [];
      for (const item of list) {
        // 安全边界：只下发控制面托管的 /uploads/ 引用，外链/本地路径不进入执行上下文
        if (!item.url.startsWith('/uploads/')) continue;
        const mime = WorkerDispatcher.attachmentMimeOf(item.ext);
        const filename = item.name;
        attachments.push({ url: item.url, mime, filename });
        const isImage =
          WorkerDispatcher.IMAGE_ATTACHMENT_MIME[item.ext] !== undefined;
        pointers.push(
          isImage
            ? `【附件图片】用户附了一张图片（${filename}），已放入本次执行的上下文，请查看图片内容后再作答。`
            : `【附件文件】用户附了文件（${filename}），文件已随消息发送，worker 会下载到执行目录（attachments/${filename}），请用可用工具读取/解压/解析；无法处理时如实告知用户。`,
        );
      }
      if (attachments.length === 0) return null;
      return { attachments, pointer: pointers.join('\n') };
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.warn(
        `触发消息 ${messageId} 附件查询失败，按纯文本分派: ${this.describeError(err)}`,
      );
      return null;
    }
  }

  private clearPendingWatchdog(scope: string, agentId: string): void {
    const existing = this.pending.get(`${scope}:${agentId}`);
    if (existing) {
      clearTimeout(existing.timer);
      this.pending.delete(`${scope}:${agentId}`);
      this.pendingBySession.delete(existing.sessionId);
      this.silentWakeAttempts.delete(existing.sessionId);
      // 终态（或本轮结束）：durable deadline 同步取消，防到期误收割。
      void this.cancelSilenceTrigger(
        existing.triggerDedupKey,
        '会话已完成本轮（已收到回复），看门狗正常结束',
      );
    }
  }

  /** 按平台 sessionId 清除静默 watchdog（终态事件/清除路径，taskId/agentId 未知）。 */
  private clearPendingWatchdogBySession(sessionId: string): void {
    this.silentWakeAttempts.delete(sessionId);
    const key = this.pendingBySession.get(sessionId);
    if (!key) {
      return;
    }
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      this.pending.delete(key);
      void this.cancelSilenceTrigger(
        existing.triggerDedupKey,
        '会话已结束本轮等待（回复或终态），看门狗正常取消',
      );
    }
    this.pendingBySession.delete(sessionId);
  }

  /** 广播 agent.error（FR-21，scope=task；team-mode 传 teamId 走 team scope，task-mode 不变）；广播异常吞掉不阻断主流程。 */
  private async broadcastAgentError(event: {
    taskId: string;
    agentId: string;
    sessionId?: string | null;
    level?: 'tool' | 'message' | 'retry';
    errorType?: string;
    retryInfo?: unknown;
    message?: string;
    teamId?: string;
  }): Promise<void> {
    try {
      await this.realtime.broadcast(
        EVENT_TYPES.AGENT_ERROR,
        {
          taskId: event.taskId,
          agentId: event.agentId,
          sessionId: event.sessionId ?? null,
          level: event.level ?? 'message',
          errorType: event.errorType ?? 'dispatch_failed',
          ...(event.retryInfo !== undefined
            ? { retryInfo: event.retryInfo }
            : {}),
          ...(event.message !== undefined ? { message: event.message } : {}),
        },
        event.teamId
          ? ({ type: 'team', id: event.teamId } as any)
          : { type: 'task', id: event.taskId },
      );
    } catch (err) {
      void err; // 故意忽略：降级路径，错误原因不改变语义
      this.logger.error(`agent.error 广播失败: ${this.describeError(err)}`);
    }
  }

  /** 错误归一：WorkerUnavailableException 已带 workerId，直接透传 message。 */
  private describeError(err: unknown): string {
    if (err instanceof WorkerUnavailableException) {
      return err.message;
    }
    if (err instanceof Error) {
      return err.message;
    }
    return String(err);
  }

  /** 消息 DTO（09 篇 §2.4）：content/mentions 透传 Json；createdAt ISO8601（对齐 ChatService）。 */
  private toMessageDto(row: MessageRow) {
    return {
      id: row.id,
      channelId: row.channelId,
      senderType: row.senderType,
      senderId: row.senderId,
      senderInstanceId: row.senderInstanceId,
      content: row.content,
      mentions: row.mentions ?? [],
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/** F2 C1：延迟（unref 防阻塞进程退出；fake timers 下可被 advanceTimersByTimeAsync 推进）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
