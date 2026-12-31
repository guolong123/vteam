import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IdGeneratorService } from '../common/id-generator';
import {
  CHANNEL_TYPE,
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
  SESSION_STATUS,
} from '../common/constants/event.constants';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { MessageQuestionDispatcher } from '../message-channels/message-question.dispatcher';
import { runWithTenant } from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { RealtimeScope } from '../realtime/realtime.service';
import { RealtimeService } from '../realtime/realtime.service';
import { WorkerEventDto } from './dto/worker-event.dto';
import { WorkerClient } from './worker.client';
import { WORKER_ERRORS } from './workers.constants';
import {
  concatText,
  extractConclusionParts,
  hasRenderableContent,
  mergePartsById,
  normalizeParts,
  stripInjectedPromptParts,
} from '../chat/message-parts';
import { inferErrorType } from './infer-error-type';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

/** task.completed 回流负载（worker 侧 step-finish 实测字段，T10 WorkerDispatcher 消费）。
 * sessionId 语义：平台 Session 主键（s_ 前缀）；worker 若误上报 opencode 会话 id
 * （ses_ 前缀），Ingress 经 Session.instanceRef 反查映射（F2 MINOR 防御）。 */
export interface TaskCompletedPayload {
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  /** 执行注册注销用（dispatcher unregisterExecution 需定位 worker:task 活跃记录）。 */
  workerId?: string;
  /**
   * 消息来源频道 id（DispatchRequest.channelId 透传）。轮询回流路径携带，供
   * resolveChannel 群聊优先（用户在群聊频道 @agent → 回复回流群聊而非 DM）。
   * ingress task.completed 回调路径（worker 不上报）缺省，保持现状 DM 优先行为。
   */
  channelId?: string;
  text?: string;
  parts?: unknown;
  tokens?: unknown;
  cost?: number;
  /**
   * 用量口径模型标识（`providerID/modelID` 组合串，worker ctx 透传）。缺失时 worker
   * 落固定哨兵串 `'unknown'`（worker/src/protocol/worker-protocol.ts UNKNOWN_MODEL_KEY）。
   *
   * 可选——存量/旧版本 worker 事件不带该字段，消费方需自行兜底。消费（落库）属
   * usage-sink，本类型仅声明。
   */
  model?: string;
  /** Agent 声明产出物（12 篇 §3.1 声明形状，T10 直连 ArtifactsService 归档）。 */
  artifacts?: unknown[];
  [key: string]: unknown;
}

/** agent.status 回流负载（对齐 DispatcherLoadingEvent 契约 + error 扩展）。 */
export interface AgentStatusPayload {
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  /** 消息来源频道 id（worker 上送透传；ingress 不消费，回调/前端映射链透传）。 */
  channelId?: string;
  /** 进行中阶段：thinking → operating（FR-20 两阶段指示器）。 */
  phase?: string;
  /** loading=进行中 / error=失败（缺省按 loading 处理）。 */
  status?: 'loading' | 'error';
  /** status=error 时附带的错误消息。 */
  error?: string;
  [key: string]: unknown;
}

/**
 * 会话活动事件负载（任务 5 判死 watchdog 数据源）：
 * 每次会话收到回流事件时通知订阅者（WorkerDispatcher）——用于清除首字超时
 * watchdog（任何事件都算「有响应」）与维护 running 会话集合。
 */
export interface ActivityPayload {
  sessionId: string;
  taskId?: string;
  agentId?: string;
  /** 活动来源事件类型。 */
  kind: 'delta' | 'session.updated' | 'task.completed' | 'agent.status';
  /** session.updated 时的原始 status（running/idle 等，判 running 进入/离开用）。 */
  status?: string;
}

/**
 * message.part.delta 回流负载（方案 A worker 主动推，worker 执行端点协议契约）：
 * `{taskId, agentId, sessionId, channelId, parts, status: 'streaming'}`。
 * channelId 语义 = 消息来源频道（resolveChannel 已支持 preferredChannelId）；
 * parts 为流式增量 part 数组（type=text/reasoning/tool 等，对齐 opencode part 形状）。
 */
export interface MessagePartDeltaPayload {
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  channelId?: string;
  parts?: unknown;
  status?: string;
  [key: string]: unknown;
}

/** session.question 回流负载（worker 检测 serve pending question 后上送）。
 * sessionId 语义 = opencode 会话 id（ses_ 前缀，ingress 经 instanceRef 反查平台主键）；
 * requestId = serve question 请求 id（que_ 前缀，AgentQuestion.requestId 唯一键）。 */
export interface SessionQuestionPayload {
  sessionId?: string;
  requestId?: string;
  taskId?: string;
  agentId?: string;
  questions?: unknown;
  [key: string]: unknown;
}

/** session.permission 回流负载（worker 检测 serve pending 权限请求后上送）。
 * permissionId = serve 权限请求 id（per_ 前缀，AgentQuestion.requestId 唯一键）。 */
export interface SessionPermissionPayload {
  sessionId?: string;
  permissionId?: string;
  taskId?: string;
  agentId?: string;
  type?: string;
  pattern?: string | string[];
  title?: string;
  [key: string]: unknown;
}

/**
 * 会话活动事件通知负载（判死 watchdog 消费，T10 WorkerDispatcher 注册 onSessionActivity）：
 * 任何「worker 开始/正在产出」的回流事件（session.updated(running) / message.part.delta /
 * agent.status / task.completed）都会触发——dispatcher 据此清除首字超时 watchdog +
 * 刷新空闲判死计时。`type` 为原始事件类型；session.updated 时 `status` 携带目标状态。
 */
export interface SessionActivityPayload {
  type?: string;
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  status?: string;
  [key: string]: unknown;
}

type TaskCompletedCallback = (payload: TaskCompletedPayload) => void;
type AgentStatusCallback = (payload: AgentStatusPayload) => void;
type ActivityCallback = (payload: ActivityPayload) => void;
type SessionActivityCallback = (payload: SessionActivityPayload) => void;

/** task_events 主键前缀（对齐 tasks.service ID_PREFIX.taskEvent，续号同源）。 */
const TASK_EVENT_ID_PREFIX = 'te';

/** 流式消息主键前缀（与 ChatService/WorkerDispatcher 共享 IdGeneratorService 的 'm' 计数）。 */
const MESSAGE_ID_PREFIX = 'm';

/** 内存去重窗口上限（D4：seq 单调递增下保留最近 N 条即可覆盖连接内有序重发）。 */
export const DEDUP_WINDOW = 1000;

/**
 * 上游身份（worker 归一后随事件负载下发；opencode v2 适配 T12）。
 *
 * - `eventId`：v2 帧的 `evt_…` id —— **跨 worker 重启稳定**（worker 自己的
 *   `evw_<bootId>_<seq>` 会随重启变，上游 id 不会）。
 * - `aggregateId` / `seq`：v2 帧的 `durable` 块（`{aggregateID, seq, version}`）——
 *   **仅 durable 事件有**（实测 delta 帧无 `durable`）。
 * - `ordinal`：v2 文本增量的单调序号 —— **仅 delta 事件有**，在同一条 assistant
 *   消息内单调递增。
 */
export interface UpstreamIdentity {
  eventId: string;
  aggregateId?: string;
  seq?: number;
  ordinal?: number;
}

/**
 * 从事件负载里读上游身份（缺失 / 畸形 → undefined，即「无上游身份」）。
 *
 * 上游身份放在**事件负载**的 `upstream` 字段里（worker → server 的契约）；
 * 老 worker 不带该字段 → 走 `(workerId, eventId)` 的存量去重口径。
 */
function readUpstreamIdentity(
  dto: WorkerEventDto,
): UpstreamIdentity | undefined {
  const raw = (dto.payload as { upstream?: unknown } | null | undefined)
    ?.upstream;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const eventId =
    typeof record.eventId === 'string' && record.eventId !== ''
      ? record.eventId
      : undefined;
  if (eventId === undefined) {
    return undefined;
  }
  const aggregateId =
    typeof record.aggregateId === 'string' && record.aggregateId !== ''
      ? record.aggregateId
      : undefined;
  const seq =
    typeof record.seq === 'number' && Number.isFinite(record.seq)
      ? record.seq
      : undefined;
  const ordinal =
    typeof record.ordinal === 'number' && Number.isFinite(record.ordinal)
      ? record.ordinal
      : undefined;
  return {
    eventId,
    ...(aggregateId !== undefined ? { aggregateId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(ordinal !== undefined ? { ordinal } : {}),
  };
}

/**
 * 幂等键（**唯一**构造点；`isDuplicate` 只消费这里算出的键）。
 *
 * 三类事件 → 三个键：
 * 1. **durable**（带 `aggregateId` + `seq`）→ `upstream:<aggregateId>:<seq>`
 *    —— 上游 id 不随 worker 重启变化 ⇒ **worker 重启后重放同一上游事件仍判重**
 *    （这是本次改动的核心：worker 自己的 `evw_<bootId>_<seq>` 会变）。
 * 2. **ephemeral delta**（无 durable，有 `ordinal`）→ `upstream:<eventId>:<ordinal>`
 *    —— `ordinal` 在同一 assistant 消息内单调 ⇒ 同一帧重投不会被应用两次。
 *    口径说明：键里**同时**带 eventId 与 ordinal ⇒ 「同 ordinal 不同 eventId」
 *    视为**不同**事件（保守：宁可多处理一次，也不吞掉一条真实增量）。
 * 3. **其余**（无上游身份：老 worker、`worker.heartbeat`、`instance.created`、
 *    `git.op` 等非上游事件）→ `worker:<workerId>:<eventId>`（存量口径不变）。
 *
 * 注：ephemeral 且**无 ordinal** 的上游事件（如 v2 的 `form.created` → vteam 的
 * `session.question`）落到 `upstream:<eventId>`——v2 帧 id 本身全局唯一，重投仍判重。
 */
export function dedupKeyOf(dto: WorkerEventDto): string {
  const upstream = readUpstreamIdentity(dto);
  if (!upstream) {
    return `worker:${dto.workerId}:${dto.eventId}`;
  }
  if (upstream.aggregateId !== undefined && upstream.seq !== undefined) {
    return `upstream:${upstream.aggregateId}:${upstream.seq}`;
  }
  if (upstream.ordinal !== undefined) {
    return `upstream:${upstream.eventId}:${upstream.ordinal}`;
  }
  return `upstream:${upstream.eventId}`;
}

/** message.part.delta 组装态缓存上限（有界；超限淘汰最旧——淘汰前会先把该条目
 *  未落库的尾段 flush 掉，见 cacheAssembled/flushEvictedStream）。 */
const ASSEMBLING_CACHE_MAX = 256;

/**
 * message.part.delta **落库节流窗口**（毫秒）：同一流式键在该窗口内至多落库一次。
 *
 * 事故背景（生产 OOM + 磁盘打满双事故）：worker 以 7-35 delta/s 上送，旧实现对
 * **每个** delta 都把全量累积 content 写回 messages 行 —— 行归档增长，单行实测
 * 1.25MB/行；MySQL 行格式 binlog 每次记录整个更新后的行 → binlog 20-30GB/h
 * → 共享 NFS 983GB 被打满 → mysqld `posix_fallocate ... error 28`(ENOSPC)
 * crash-loop → 全站 HTTP 500。
 *
 * 为什么取 1000ms：
 * - 对观察到的 7-35 delta/s：最松散 35 个增量合并成 1 次写（写次数 ÷35）、
 *   最密 7 个增量合并成 1 次写（写次数 ÷7），两个量级都显著下降；
 * - SSE 广播**不受影响**——每个 delta 仍广播一帧（仅增量 payload，见
 *   handleMessagePartDelta 的 deltaOnly 契约），前端流式体验逐字不变；
 * - REST 历史最多滞后 1s：只有流式中刷新页面才可能观察到，肉眼不可感知；
 * - 进程崩溃的最坏暴露 = 最近 1s 的增量；且残留行仍为 status=processing，
 *   会被 D2 清扫标 failed（不会把截断内容当成完整消息呈现）。
 *
 * 节流只影响**稳态写频率**，不影响最终一致性：终态（task.completed /
 * agent.status{error} / dispatcher 判死清扫钩子 invalidateDeltaStream）与淘汰
 * （ASSEMBLING_CACHE_MAX）都会强制 flush 未落库尾段。
 */
export const DELTA_PERSIST_INTERVAL_MS = 1000;

/** Session.status 允许的流转值（SESSION_STATUS.created 为 bind 前初始态，worker 不回流该值）。 */
const SESSION_STATUS_ALLOWED: Set<string> = new Set(
  Object.values(SESSION_STATUS),
);

/** 消息行（messages 表；content/mentions 为 Json 列），对齐 worker-dispatcher 的 MessageRow 契约。 */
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
 * message.part.delta 组装态缓存项 = messages 行的内存镜像 + 节流账本。
 *
 * `parts` 是**真理源**（每个 delta 合并后的最新态）；DB 行可能滞后 `parts`
 * （节流跳过的增量）。`dirty` 标记滞后的存在，`lastFlushAt` 是节流闸门，
 * `row` 是上次成功落库返回的行（节流跳过的 delta 靠它提供广播帧的 DB 侧标识字段）。
 */
type AssemblingEntry = {
  messageId: string;
  parts: Array<Record<string, unknown>>;
  /** true = 有尚未落库的增量（节流跳过 / 上次写失败）→ 淘汰与终态必须 flush。 */
  dirty: boolean;
  /** 上次成功落库的 Date.now()（DELTA_PERSIST_INTERVAL_MS 闸门基准）。 */
  lastFlushAt: number;
  /** 上次成功落库返回的行（广播 message 标识字段的来源，不含 content）。 */
  row: MessageRow;
  /**
   * 节流窗口到期后的延迟落库定时器：长工具调用期间后续 delta 可能长时间不来，
   * 只靠「下一次 delta」补写会让 DB 长期停在旧快照（刷新/历史读到缺 input 的
   * running 工具卡）。到期后自动把 dirty 尾段落库。
   */
  flushTimer?: ReturnType<typeof setTimeout>;
};

/**
 * Worker 事件回流入口（T9，架构决策 D1 全 push 三通道之事件回调）。
 *
 * 职责边界（D5 铁律，防双写）：
 * - **只做**：幂等去重 + 语义转换 + RealtimeService.emit 转发 + 回调通知；
 * - **不做**：消息落库 / 广播 chat.message.new / emitFinal——落库与广播归
 *   T10 WorkerDispatcher 回流处理器（注册 onTaskCompleted 回调消费，按
 *   worker task.completed 事件模板处理）。
 *
 * 各事件语义（计划 §MUST DO）：
 * - worker.heartbeat → 忽略（心跳走单独端点 POST /workers/:id/heartbeat）
 * - instance.created → 仅日志确认（TaskGroupInstance 已在 T12 bindSessionToWorker 时落库）
 * - session.updated → 更新 Session.status + emit `session.updated`（RealtimeService 先落库后广播）
 * - message.part.delta → 流式中间态**有界频率**累积落库（processing 消息，private /
 *   team_group 来源均写目标私聊频道的全量 parts；同一流式键 DELTA_PERSIST_INTERVAL_MS
 *   内至多写一次，尾段由终态/淘汰强制 flush）+ emit `message.part.delta`
 *   （scope=channel，deltaOnly 增量帧：不含全量 message 快照，省 SSE 带宽）
 * - agent.status → emit `agent.loading` / `agent.error`（映射 phase/status/error）+ onAgentStatus 回调
 * - task.completed → 最高优先级：解析 payload → onTaskCompleted 回调（T10 注册做
 *   落库+广播+emitFinal）；Ingress 自身不 emit task.completed
 *
 * 幂等（opencode v2 适配 T12）：内存 Map（键口径见 `dedupKeyOf`）+ 窗口环形缓冲
 * （保留最近 DEDUP_WINDOW 条）；已见 → 返回 false 不重复处理。
 *
 * 键分三类（**上游身份优先**）：
 * - durable 上游事件 → `upstream:<aggregateId>:<seq>`：**worker 重启后重放同一上游
 *   事件仍判重**（上游 id 不变，worker 自己的 `evw_<bootId>_<seq>` 会变）。
 * - ephemeral delta → `upstream:<eventId>:<ordinal>`：同一帧重投不重复应用。
 * - 无上游身份（老 worker / 心跳 / instance.created / git.op 等）→ 沿用
 *   `worker:<workerId>:<eventId>`，存量行为不变。
 *
 * ⚠️ **已知限制（不要误读为已修）**：去重表是**纯内存**的 ⇒ **server 重启后去重
 * 状态全丢**，同一上游事件在 server 重启后仍会被重新处理一次。本次修的是
 * **worker 重启**；server 重启的持久化去重需要 DB 唯一索引，**本阶段零 DDL 铁律
 * 下不做**（生产级方案见 Phase 5）。
 */
@Injectable()
export class WorkerEventIngress {
  private readonly logger = new Logger(WorkerEventIngress.name);

  /**
   * 去重键 → 是否已见（键口径见 `dedupKeyOf`：上游身份优先，无上游身份回落到
   * `workerId:eventId`）；环形缓冲保证窗口内淘汰。
   *
   * ⚠️ **纯内存**：server 重启后本表全丢 ⇒ server 重启后同一上游事件仍会被重新
   * 处理一次。**本次改动只修 worker 重启**（上游 id 跨 worker 重启稳定）。
   * server 重启的持久化去重需 DB 唯一索引，本阶段**零 DDL**故不做。
   */
  private readonly seen = new Map<string, true>();
  /** 键插入序（先进先出淘汰窗口）。 */
  private readonly order: string[] = [];

  private readonly taskCompletedCallbacks: TaskCompletedCallback[] = [];
  private readonly agentStatusCallbacks: AgentStatusCallback[] = [];
  private readonly sessionActivityCallbacks: SessionActivityCallback[] = [];

  /** message.part.delta 落库串行队列：`channelId|senderId`（= findFirst 定位身份）→ 在途 promise 链。
   *  worker 侧 delta 不 await 连发、handleEvent 各 handler 并发执行，
   *  findFirst(无行)→create 是典型 check-then-act，并发下会建出多条 processing 行
   *  （UI 上同一段独白重复成多条消息）。按定位身份串行化即可关闭，无需 DB 唯一约束。 */
  private readonly partDeltaChains = new Map<string, Promise<unknown>>();

  /**
   * message.part.delta 组装态缓存：流式键 `channelId|agentId` → 当前 processing 消息的
   * `AssemblingEntry`（避免每 delta 重读整条消息历史导致的 O(N²) 内存放大）。
   * 命中即用内存组装态增量合并，跳过 message.findFirst 全量 content 回读 + 从 DB
   * 重新推导整条消息；未命中仍以 DB 为准（findFirst → create/update）。key 中的 channelId
   * 指**落库目标频道**（private 独白，见 resolveDeltaStreamKey）；task.completed 时按同键精准失效。
   *
   * 缓存项同时是节流账本：`dirty` 为 true 表示内存组装态领先 DB 行（窗口内跳过的增量）。
   * 因此**带病条目绝不被静默丢弃**——淘汰前先 flush（见 cacheAssembled/flushEvictedStream），
   * 否则下一条同键 delta 走 MISS 从 DB 回读时会丢掉未落库的中段。
   */
  private readonly assemblingMessages = new Map<string, AssemblingEntry>();

  /** 会话最近输出活动时间（sessionId → Date.now()，空闲判死数据源）。
   *  仅 delta/task.completed/session.updated 三类「输出活动」刷新；agent.status
   *  只通知订阅者不清计时（不构成持续输出，防 worker 仅上送状态变化不产字误保活）。 */
  private readonly sessionActivity = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly idGen: IdGeneratorService,
    // 主 Agent 自环权限的自动放行需要直连 worker 回复 serve（best-effort）。
    // @Optional：既有单测零 provider 构造仍可编译（缺席时该功能降级为「不自动放行」）。
    @Optional()
    private readonly workerClient?: WorkerClient,
    /**
     * 提问/权限卡片的企微推送：经 ModuleRef **运行时**取 MessageQuestionDispatcher。
     *
     * 不能直接在本模块 import MessageChannelsModule —— 会与 ChatModule 形成循环
     * 依赖（实测 Nest 启动失败：`ChatModule imports[1] is undefined`）。
     * ModuleRef.get({ strict:false }) 从全局容器取已注册的 provider，不建模块边。
     */
    @Optional()
    private readonly moduleRef?: ModuleRef,
    /** 审计日志落库（audit.log 事件；@Optional 兼容既有单测零 provider 构造）。 */
    @Optional()
    private readonly auditLogs?: AuditLogsService,
  ) {}

  /** 订阅 task.completed 回流（T10 WorkerDispatcher 构造时注册：落库+广播+emitFinal）。 */
  onTaskCompleted(cb: TaskCompletedCallback): this {
    this.taskCompletedCallbacks.push(cb);
    return this;
  }

  /** 订阅 agent.status 回流（T10 可据此跟踪 loading/error 时序）。 */
  onAgentStatus(cb: AgentStatusCallback): this {
    this.agentStatusCallbacks.push(cb);
    return this;
  }

  /**
   * 订阅会话活动事件（判死 watchdog：T10 WorkerDispatcher 构造时注册）——任何开始/正在
   * 产出的回流事件（session.updated / message.part.delta / agent.status / task.completed）
   * 都经此通知，dispatcher 据此清除首字超时 watchdog 并刷新空闲判死计时。
   */
  onSessionActivity(cb: SessionActivityCallback): this {
    this.sessionActivityCallbacks.push(cb);
    return this;
  }

  /** 查询会话最近输出活动时间（未记录 → undefined）。 */
  getLastActivity(sessionId: string): number | undefined {
    return this.sessionActivity.get(sessionId);
  }

  /** 去重表当前条目数（诊断/测试用；窗口有界 ⇒ 恒 ≤ DEDUP_WINDOW）。 */
  get dedupStoreSize(): number {
    return this.seen.size;
  }

  /** 刷新会话输出活动时间（空闲判死计时器；有 sessionId 才记录）。
   *  trigger-unification todo-7 双写：内存 sessionActivity map + DB
   *  Session.lastActivityAt（重启后内存丢失，scanIdleSessions 凭 DB 列判死）。
   *  DB 写 fail-open（warn + 继续），controller 恒定 202 不受影响。 */
  private touchSessionActivity(payload: SessionActivityPayload): void {
    if (typeof payload.sessionId === 'string' && payload.sessionId) {
      this.sessionActivity.set(payload.sessionId, Date.now());
      void this.persistSessionActivity(payload.sessionId);
    }
  }

  /** 双写 DB 侧：尽力而为，失败只记 warn 永不抛错（sidecar 惯例）。 */
  private async persistSessionActivity(sessionId: string): Promise<void> {
    try {
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { lastActivityAt: new Date() },
      });
    } catch (err) {
      this.logger.warn(
        `[ingress] session ${sessionId} lastActivityAt 回写失败（fail-open，内存计时不受影响）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 消费一个 worker 事件。返回 true=首次处理；false=重复（幂等跳过）。
   * 各 type 的 handler 内部 catch 异常记日志（事件回流尽力而为，不向上抛——
   * controller 恒定 202，错误经 agent.error/回调链反馈）。
   */
  async handleEvent(dto: WorkerEventDto): Promise<boolean> {
    // F2 M2（MAJOR）：workerId 必须已注册——WorkerTokenGuard 只校验共享 token（所有 worker
    // 同值），不校验 workerId 归属；未注册 workerId 的事件直接 404 拒绝（防伪造注入）。
    const workerWorkspaceId = await this.workerWorkspaceOf(dto.workerId);
    if (!workerWorkspaceId) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${dto.workerId} 不存在（未注册）`,
      });
    }
    const dedupKey = dedupKeyOf(dto);
    if (this.isDuplicate(dedupKey)) {
      this.logger.debug(`[dedup] 跳过重复事件 key=${dedupKey} (${dto.type})`);
      return Promise.resolve(false);
    }
    // 事件回流在 worker 所属空间上下文内执行：租户中间件据此把会话/消息/事件的
    // 读写收敛到该空间（共享 worker 的会话归属仍以会话自身的 workspaceId 为准）。
    return runWithTenant(
      { workspaceId: workerWorkspaceId, mode: 'request' },
      () => this.dispatchEventByType(dto),
    );
  }

  /** 按事件类型分发（必须在 worker 空间上下文内调用）。 */
  private async dispatchEventByType(dto: WorkerEventDto): Promise<boolean> {
    switch (dto.type) {
      case 'worker.heartbeat':
        // 心跳走 POST /workers/:id/heartbeat 单独端点（T7），事件通道忽略
        this.logger.debug(
          `[ingress] 忽略 ${dto.type}（心跳经单独端点，workerId=${dto.workerId}）`,
        );
        break;
      case 'instance.created':
        // TaskGroupInstance 已由 T12 bindSessionToWorker 事务落库，此处仅确认
        this.logger.log(
          `[ingress] instance.created workerId=${dto.workerId} payload=${JSON.stringify(dto.payload)}`,
        );
        break;
      case 'session.updated':
        return this.handleSessionUpdated(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] session.updated 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'message.part.delta':
        // Phase 4 流式（方案 A worker 主动推）：累积落库 processing 消息 + 广播
        // MESSAGE_PART_DELTA（scope=channel）；异常吞错不阻断（事件回流尽力而为）。
        return this.handleMessagePartDelta(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] message.part.delta 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'agent.status':
        return this.handleAgentStatus(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] agent.status 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'task.completed':
        return this.handleTaskCompleted(dto);
      case 'git.op':
        // T6：git 工具执行审计 → task_events 落库（metadata Json：agent/repo_url/action/exit）
        return this.handleGitOp(dto);
      case 'session.question':
      case 'session.permission':
        // 模型提问/工具权限确认：AgentQuestion 落库 + emit AGENT_QUESTION（scope=task/team，
        // 团队会话发 team 域），前端会话页弹窗；异常吞错不阻断（事件回流尽力而为）。
        return this.handleAgentQuestion(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] ${dto.type} 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'session.compact':
        // 会话上下文压缩（开始/完成）：落 system 消息到来源频道 + SSE 广播。
        // best-effort：异常吞错不阻断（本事件纯属用户可见性/审计，不影响回复主链路）。
        return this.handleSessionCompact(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] session.compact 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'session.background':
        // 后台 shell 任务开始/结束：维护 Session.backgroundTasks + SSE 广播，供前端显示
        // 「后台任务运行中」状态；best-effort 不阻断主事件链。
        return this.handleSessionBackgroundTask(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] session.background 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
      case 'audit.log':
        // worker 侧模型错误审计（仅记录不中止）：落 audit_logs，best-effort 不阻断。
        return this.handleAuditLog(dto)
          .catch((err: unknown) => {
            this.logger.error(
              `[ingress] audit.log 处理失败: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .then(() => true);
    }
    return Promise.resolve(true);
  }

  // ---- 语义转换 ----

  /** session.updated：更新 Session.status（合法值映射）+ emit session.updated。
   *  wave1 对齐：worker 上送 sessionId 为 opencode 会话 id（ses_ 前缀，exec-server.ts
   *  透传 dispatch 下发值）——先经 instanceRef 反查为平台 Session 主键（s_ 前缀），
   *  后续 updateMany/emit/activity 通知统一用平台主键（dispatcher watchdog 以
   *  target.sessionId=s_ 注册，域不一致会导致首字 watchdog 永不清除）。 */
  private async handleSessionUpdated(dto: WorkerEventDto): Promise<void> {
    const raw = dto.payload as {
      sessionId?: unknown;
      status?: unknown;
      taskId?: unknown;
      agentId?: unknown;
    };
    const sessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (sessionId === null) {
      // T9：旧 worker 迁移后的迟到事件 → 丢弃（不改状态、不 emit、不通知）
      return;
    }
    const mapped = this.mapSessionStatus(raw.status);
    // 本轮失败 ≠ 会话不可用（2026-11-25 线上丢上下文事故）：
    // worker 在「本轮终态非 succeeded」时无条件上送 session.updated{failed}，
    // 而 failed 曾被当成「会话已坏」→ 下一次派发清 instanceRef 重建，agent 的连续
    // 上下文清零（实测 s_0000000018：ses_ee68b6891ffe… → ses_defb66352ffe…，新会话
    // messages=[]）。本轮结果应记在 last_turn_outcome，会话状态只反映「是否可继续投递」。
    if (mapped === SESSION_STATUS.failed) {
      try {
        await this.prisma.session.updateMany({
          where: { id: sessionId ?? '' },
          data: { lastTurnOutcome: 'error' },
        });
      } catch (err) {
        this.logger.warn(
          `[ingress] session ${sessionId ?? '-'} lastTurnOutcome 更新失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await this.realtime.emit(
        EVENT_TYPES.SESSION_UPDATED,
        {
          sessionId: sessionId ?? null,
          // 前端仍要看到「这轮失败了」：原样透传 failed，但**不落库**为会话状态。
          status: 'failed',
          workerId: dto.workerId,
        },
        this.scopeOf(raw.taskId),
      );
      if (sessionId) {
        this.touchSessionActivity({ type: 'session.updated', sessionId });
        this.notify(this.sessionActivityCallbacks, {
          type: 'session.updated',
          sessionId,
          taskId: this.str(raw.taskId),
          status: 'failed',
        });
      }
      return;
    }
    if (sessionId && mapped) {
      // updateMany 幂等：status 已一致时不产生更新（不抛）。
      // DB 更新失败仅记 warn，不阻断 emit——事件流转优先（前端感知），落库终态由 T10/重放兜底。
      try {
        const res = await this.prisma.session.updateMany({
          where: { id: sessionId, status: { not: mapped } },
          data: { status: mapped },
        });
        if (res.count > 0) {
          this.logger.log(
            `[ingress] session ${sessionId} status → ${mapped}（workerId=${dto.workerId}）`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `[ingress] session ${sessionId} status 更新失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.realtime.emit(
      EVENT_TYPES.SESSION_UPDATED,
      {
        sessionId: sessionId ?? null,
        status: mapped ?? (typeof raw.status === 'string' ? raw.status : null),
        workerId: dto.workerId,
      },
      this.scopeOf(raw.taskId),
    );
    // 判死 watchdog：session 状态流转即活动事件（running 刷新 idle 计时/非 running 结束追踪）
    if (mapped && sessionId) {
      this.touchSessionActivity({ type: 'session.updated', sessionId });
      this.notify(this.sessionActivityCallbacks, {
        type: 'session.updated',
        sessionId,
        taskId: this.str(raw.taskId),
        status: mapped,
      });
    }
  }

  /**
   * session.background：后台 shell 任务开始/结束。
   *
   * 维护 `sessions.background_tasks` JSON 列表（仅存运行中项，按 shell id 幂等增删），
   * 并通过 `session.updated` SSE 广播最新列表（含 teamId/taskId 归属，便于前端按团队域过滤）。
   * best-effort：落库/广播失败只记 warn，不影响主回复链路。
   */
  private async handleSessionBackgroundTask(
    dto: WorkerEventDto,
  ): Promise<void> {
    const raw = dto.payload as {
      sessionId?: unknown;
      taskId?: unknown;
      agentId?: unknown;
      action?: unknown;
      shell?: unknown;
    };
    const action =
      raw.action === 'started'
        ? 'started'
        : raw.action === 'ended'
          ? 'ended'
          : '';
    const shellRaw =
      raw.shell !== null &&
      typeof raw.shell === 'object' &&
      !Array.isArray(raw.shell)
        ? (raw.shell as Record<string, unknown>)
        : null;
    const shellId = shellRaw ? this.str(shellRaw.id) : '';
    if (!action || !shellId) {
      this.logger.warn(
        `[ingress] session.background 非法 payload（action=${String(raw.action)} shellId=${shellId || '-'}），忽略`,
      );
      return;
    }
    const platformSessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (platformSessionId === null) {
      return;
    }
    if (!platformSessionId) {
      this.logger.warn(
        `[ingress] session.background 无法解析平台会话（session=${this.str(raw.sessionId) || '-'} worker=${dto.workerId}），忽略`,
      );
      return;
    }
    let row: {
      id: string;
      status: string | null;
      teamId: string | null;
      taskId: string | null;
      backgroundTasks: unknown;
    } | null = null;
    try {
      row = (await this.prisma.session.findUnique({
        where: { id: platformSessionId },
        select: {
          id: true,
          status: true,
          teamId: true,
          taskId: true,
          backgroundTasks: true,
        },
      })) as typeof row;
    } catch (err) {
      this.logger.warn(
        `[ingress] session.background 读会话失败 session=${platformSessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
    if (!row) return;
    const current = this.normalizeBackgroundTasks(row.backgroundTasks);
    let next = current;
    if (action === 'started') {
      const status = (shellRaw && this.str(shellRaw.status)) || 'running';
      if (status === 'running') {
        const item = this.normalizeBackgroundTaskItem(
          shellRaw,
          shellId,
          status,
        );
        const idx = current.findIndex((t) => t.id === shellId);
        next =
          idx >= 0
            ? current.map((t, i) => (i === idx ? item : t))
            : [...current, item];
      } else {
        next = current.filter((t) => t.id !== shellId);
      }
    } else {
      next = current.filter((t) => t.id !== shellId);
    }
    if (JSON.stringify(next) === JSON.stringify(current)) {
      return;
    }
    try {
      await this.prisma.session.update({
        where: { id: platformSessionId },
        data: {
          backgroundTasks: next as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      this.logger.warn(
        `[ingress] session.background 落库失败 session=${platformSessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const teamId =
      typeof row.teamId === 'string' && row.teamId ? row.teamId : null;
    const rawTaskId = this.str(raw.taskId);
    const taskId =
      (typeof row.taskId === 'string' && row.taskId ? row.taskId : null) ??
      (rawTaskId && rawTaskId.startsWith('team:') ? rawTaskId : null);
    const scope: RealtimeScope = teamId
      ? { type: 'team', id: teamId }
      : taskId
        ? { type: 'task', id: taskId }
        : { type: 'global' };
    await this.realtime.emit(
      EVENT_TYPES.SESSION_UPDATED,
      {
        sessionId: platformSessionId,
        status: typeof row.status === 'string' ? row.status : null,
        workerId: dto.workerId,
        backgroundTasks: next,
        ...(teamId ? { teamId } : {}),
        ...(taskId ? { taskId } : {}),
      },
      scope,
    );
  }

  /** 归一 Session.backgroundTasks JSON（容错：非数组/脏项忽略）。 */
  private normalizeBackgroundTasks(raw: unknown): Array<{
    id: string;
    command: string;
    status: string;
    pid?: number;
    startedAt?: string;
  }> {
    if (!Array.isArray(raw)) return [];
    const out: Array<{
      id: string;
      command: string;
      status: string;
      pid?: number;
      startedAt?: string;
    }> = [];
    for (const item of raw) {
      if (item === null || typeof item !== 'object' || Array.isArray(item))
        continue;
      const rec = item as Record<string, unknown>;
      const id = this.str(rec.id);
      if (!id) continue;
      out.push(
        this.normalizeBackgroundTaskItem(
          rec,
          id,
          this.str(rec.status) || 'running',
        ),
      );
      if (out.length >= 50) break;
    }
    return out;
  }

  private normalizeBackgroundTaskItem(
    rec: Record<string, unknown>,
    id: string,
    status: string,
  ): {
    id: string;
    command: string;
    status: string;
    pid?: number;
    startedAt?: string;
  } {
    const command = this.str(rec.command).slice(0, 500);
    const item: {
      id: string;
      command: string;
      status: string;
      pid?: number;
      startedAt?: string;
    } = {
      id,
      command,
      status,
    };
    if (typeof rec.pid === 'number' && Number.isFinite(rec.pid))
      item.pid = rec.pid;
    const startedAt = this.str(rec.startedAt);
    if (startedAt) item.startedAt = startedAt;
    return item;
  }

  /**
   * session.compact：会话上下文压缩开始/完成的可视化与审计。
   *
   * worker 在压缩开始/完成/超时/失败时各上送一次（phase=start|done|timeout|failed）。
   * 本处理器：
   *   1) `done` 阶段把压缩时刻与前后 token 写回 Session（观测字段）；
   *   2) 每个阶段落一条 `senderType=system` 消息到来源频道并 SSE 广播——
   *      用户可见「正在整理长期会话上下文 / 已整理完成」，`start` 与终态各一条，
   *      让"隔了几天回来这次为什么慢"有据可循。
   *
   * 全部 best-effort：频道不存在/校验失败只记 warn，不抛错（压缩事件纯属
   * 可观测性，绝不阻断回复主链路）。
   */
  private async handleSessionCompact(dto: WorkerEventDto): Promise<void> {
    const raw = dto.payload as {
      sessionId?: unknown;
      taskId?: unknown;
      channelId?: unknown;
      agentId?: unknown;
      phase?: unknown;
      tokensBefore?: unknown;
      tokensAfter?: unknown;
      elapsedMs?: unknown;
      error?: unknown;
    };
    const phase =
      raw.phase === 'start' ||
      raw.phase === 'done' ||
      raw.phase === 'timeout' ||
      raw.phase === 'failed'
        ? raw.phase
        : null;
    if (!phase) {
      this.logger.warn(
        `[ingress] session.compact 非法 phase=${String(raw.phase)}，忽略`,
      );
      return;
    }
    const channelId = this.str(raw.channelId);
    if (!channelId) {
      this.logger.warn('[ingress] session.compact 缺 channelId，跳过可见提示');
      return;
    }
    // 频道存在性校验（防伪造频道 id 写脏数据）
    const channel = await this.prisma.chatChannel.findUnique({
      where: { id: channelId },
      select: { id: true },
    });
    if (!channel) {
      this.logger.warn(
        `[ingress] session.compact channel=${channelId} 不存在，跳过可见提示`,
      );
      return;
    }

    // ① 落库观测字段（仅 done 阶段，且能反查到平台 Session 主键时）
    const platformSessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (platformSessionId === null) {
      return;
    }
    if (platformSessionId && phase === 'done') {
      const before = this.intOrNull(raw.tokensBefore);
      const after = this.intOrNull(raw.tokensAfter);
      try {
        await this.prisma.session.update({
          where: { id: platformSessionId },
          data: {
            compactedAt: new Date(),
            compactTokenBefore: before,
            compactTokenAfter: after,
          },
        });
      } catch (err) {
        this.logger.warn(
          `[ingress] session.compact 观测落库失败 session=${platformSessionId}: ${(err as Error).message}`,
        );
      }
    }

    // ② 用户可见：落一条 system 消息并广播
    const text = this.compactNoticeText(phase, raw);
    const id = await this.idGen.nextId('m');
    await this.prisma.message.create({
      data: {
        id,
        channelId,
        taskId:
          this.str(raw.taskId) && !this.str(raw.taskId)!.startsWith('team:')
            ? this.str(raw.taskId)
            : null,
        senderType: SENDER_TYPE.system,
        senderId: null,
        content: { text, parts: [] },
        mentions: null,
        status: MESSAGE_STATUS.sent,
      } as any,
    });
    await this.realtime.broadcast(
      EVENT_TYPES.CHAT_MESSAGE_NEW,
      {
        message: {
          id,
          channelId,
          senderType: SENDER_TYPE.system,
          senderId: null,
          content: { text, parts: [] },
          mentions: [],
          status: MESSAGE_STATUS.sent,
          createdAt: new Date().toISOString(),
        },
      },
      { type: 'channel', id: channelId },
    );
    this.logger.log(
      `[ingress] session.compact phase=${phase} session=${platformSessionId ?? this.str(raw.sessionId) ?? '-'} 已落系统消息 ${id}`,
    );
  }

  /** 压缩各阶段的用户可见文案（简短，避免刷屏；system-marker 对长文自动折叠）。 */
  private compactNoticeText(
    phase: 'start' | 'done' | 'timeout' | 'failed',
    raw: { tokensBefore?: unknown; tokensAfter?: unknown; error?: unknown },
  ): string {
    const before = this.intOrNull(raw.tokensBefore);
    const after = this.intOrNull(raw.tokensAfter);
    switch (phase) {
      case 'start':
        return `正在整理长期会话的上下文${before !== null ? `（约 ${before.toLocaleString()} token）` : ''}，本次回复可能稍慢。`;
      case 'done':
        return `上下文已整理${before !== null && after !== null ? `：约 ${before.toLocaleString()} → ${after.toLocaleString()} token` : ''}。`;
      case 'timeout':
        return `上下文整理超时，已按原上下文继续回复（不影响本次结果）。`;
      case 'failed':
        return `上下文整理未成功，已按原上下文继续回复${this.str(raw.error) ? `（${this.str(raw.error)}）` : ''}。`;
    }
  }

  /** 安全转非负整数（脏值 → null）。 */
  private intOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : null;
  }

  /** agent.status：status=error/带 error → emit agent.error；否则 emit agent.loading（phase 透传）。 */
  private async handleAgentStatus(dto: WorkerEventDto): Promise<void> {
    const payload = dto.payload as AgentStatusPayload; // 团队实例语义：反查会话成员 id（teamMemberId），emit 载荷带 instanceId——
    // 同 agent 多实例各自 loading，前端按实例消费不再全体 loading。
    const platformSessionId = await this.resolvePlatformSessionId(
      this.str(payload.sessionId),
      dto.workerId,
      payload.taskId,
      payload.agentId,
    );
    if (platformSessionId === null) {
      return;
    }
    let instanceId: string | null | undefined;
    if (platformSessionId) {
      const sessionRow = await this.prisma.session.findUnique({
        where: { id: platformSessionId },
        select: { teamMemberId: true },
      });
      instanceId = sessionRow?.teamMemberId ?? null;
    }
    const base = {
      taskId: payload.taskId,
      agentId: payload.agentId,
      instanceId,
      sessionId: platformSessionId ?? payload.sessionId,
      workerId: dto.workerId,
    };
    const isError =
      payload.status === 'error' ||
      (typeof payload.error === 'string' && payload.error.length > 0);
    if (isError) {
      // 终态事件（worker 失败路径）：本轮流式已中断，精准失效其组装态缓存（同
      // resolveDeltaStreamKey 键，与 task.completed 处理保持同键纪律）——
      // worker/src/exec/exec-server.ts 失败路径只上送 agent.status{error} +
      // session.updated{failed}，永不上送 task.completed（唯一 emitter 在成功路径），
      // 不失效则同频道同 agent 的用户重试首 delta 命中残留缓存，把已被
      // WorkerDispatcher.failTeamProcessingMessage 标 failed 的消息行 update
      // 成新内容（失败行被静默覆盖）。
      // 节流后追加「先 flush 再失效」：窗口内跳过的增量只活在内存组装态里，失效前
      // 必须补写，否则失败行被永久截断。本方法在 notify（dispatcher failMessage
      // 标 failed）之前 await，顺序确定，用无守卫的 message.update。
      const errorStreamKey = await this.resolveDeltaStreamKey(
        this.str(payload.channelId),
        this.str(payload.sessionId),
        dto.workerId,
        payload.taskId,
        payload.agentId,
      );
      if (errorStreamKey) {
        await this.flushAndDropDeltaStream(errorStreamKey);
      }
      await this.realtime.emit(
        EVENT_TYPES.AGENT_ERROR,
        {
          ...base,
          error: payload.error ?? 'agent error',
          errorType: this.inferErrorType(payload.error),
        },
        this.scopeOf(payload.taskId),
      );
    } else {
      await this.realtime.emit(
        EVENT_TYPES.AGENT_LOADING,
        { ...base, phase: payload.phase ?? 'operating' },
        this.scopeOf(payload.taskId),
      );
    }
    this.notify(this.agentStatusCallbacks, {
      ...payload,
      // wave1 对齐（task.completed 同款）：回调侧 sessionId 归一为平台主键——
      // worker 上送 ses_（opencode 会话 id）时经 instanceRef 反查，s_ 直接透传。
      // 不归一则 dispatcher handleAgentStatus 内 findUnique(ses_) 永 miss →
      // failTeamProcessingMessage 跳过 → 失败无落库，会话页静默（团队直聊必现，
      // taskId 为 team: scope 时任务兜底分支也查不到）。SSE emit 载荷保持原样。
      sessionId: platformSessionId ?? payload.sessionId,
      workerId: dto.workerId,
    });
    // 判死 watchdog：agent 状态上报即活动（thinking/operating 均刷新 idle 计时）
    // wave1 对齐：sessionId 反查为平台主键（与 dispatcher watchdog 注册域一致）
    this.notify(this.sessionActivityCallbacks, {
      type: 'agent.status',
      sessionId: platformSessionId,
      taskId: payload.taskId,
      agentId: payload.agentId,
      status: payload.status,
    });
  }

  /** 从错误文本推断 errorType（前端分类依据；推断不出缺省 model_error，保持向后兼容）。委托共享工具。 */
  private inferErrorType(error?: string): string {
    return inferErrorType(error);
  }

  /**
   * message.part.delta：流式中间态累积落库 + 广播 MESSAGE_PART_DELTA（方案 A worker 主动推）。
   * - **目标频道 = 成员的 team 私聊频道（内心独白）**：群聊 @ 触发的处理过程（含
   *   reasoning/tool/text）统一落该成员的 team 私聊频道，私聊页流式展示完整独白；
   *   群聊只显示最终结果（task.completed 转发），不显示处理过程。private 频道反查
   *   失败（成员无 team 私聊）→ 回退来源 channelId。taskId 仅归因透传，不参与定位。
   * - 定位该会话最新一条 status=processing 的 agent 消息 → 累积更新其 content
   *   （parts 追加 + text 重新拼接）；无 processing 消息 → 新建（status=processing）。
   *   Message 表无 sessionId 列，以 channelId+senderId 唯一定位——同一 agent 在频道内
   *   同时仅一条流式消息（历史教训：每 delta 新建消息会撑爆 DB，必须聚合累积）。
   * - **落库频率有界**（DELTA_PERSIST_INTERVAL_MS）：稳态命中的 delta 在窗口内不写
   *   messages，只更新内存组装态；DB 与内存的差由 `AssemblingEntry.dirty` 记账，终态
   *   （task.completed / agent.status{error} / invalidateDeltaStream）与淘汰
   *   （ASSEMBLING_CACHE_MAX）强制补写，故 DB 不会永久滞后。
   * - 广播 payload（deltaOnly 增量契约）：`{message: {id, channelId, senderType,
   *   senderId, senderInstanceId, status, createdAt}, delta: kept, deltaOnly: true}`，
   *   scope=channel。message 只带行标识/归属/状态，**不含 content / mentions / 累积
   *   parts**；delta 仅为本次增量 parts（normalizeParts + stripInjectedPromptParts 后的
   *   kept），不再序列化全量累积消息，避免 SSE 带宽随长流式输出线性放大
   *   （曾致 48min ~800MB 流量）。**每个 delta 都广播**（节流只省 DB 写，不省帧）；
   *   窗口内跳过的 delta 取上次落库返回行的 DB 侧标识字段 + 本次 kept 合成帧。
   */
  private async handleMessagePartDelta(dto: WorkerEventDto): Promise<boolean> {
    const raw = dto.payload as MessagePartDeltaPayload;
    const sourceChannelId = this.str(raw.channelId);
    const taskId = this.str(raw.taskId);
    // wave1 对齐：worker 上送 sessionId 为 opencode 会话 id（ses_ 前缀）→ 反查平台
    // Session 主键后再用于 agentId 反查/activity 通知（域一致才与 dispatcher watchdog 匹配）。
    const sessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      taskId,
      this.str(raw.agentId),
    );
    if (sessionId === null) {
      return true;
    }
    // Todo 7 team-only：会话归属唯一读团队行（团队会话）；taskId 仅归因透传
    // （activity 通知/日志），不参与频道定位。存量任务会话无团队行 → teamId 为
    // 空 → privateTarget 为空 → 回退来源频道（私聊来源照常落库；群聊来源跳过）。
    let deltaSenderInstanceId: string | null | undefined;
    let teamIdOfSession: string | null = null;
    let teamMemberIdOfSession: string | null = null;
    if (sessionId) {
      const sRow = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { teamId: true, teamMemberId: true },
      });
      teamIdOfSession = (sRow as any)?.teamId ?? null;
      teamMemberIdOfSession = (sRow as any)?.teamMemberId ?? null;
      deltaSenderInstanceId = teamMemberIdOfSession ?? null;
    }
    let agentId = this.str(raw.agentId);
    if (!sourceChannelId) {
      this.logger.debug(
        `[ingress] message.part.delta 缺 channelId，跳过（workerId=${dto.workerId}）`,
      );
      return true;
    }
    const source = await this.prisma.chatChannel.findUnique({
      where: { id: sourceChannelId },
      select: { id: true, type: true },
    });
    if (!source) {
      this.logger.debug(
        `[ingress] message.part.delta 频道 ${sourceChannelId} 不存在，跳过`,
      );
      return true;
    }
    if (
      source.type !== CHANNEL_TYPE.private &&
      source.type !== CHANNEL_TYPE.team_group
    ) {
      this.logger.debug(
        `[ingress] message.part.delta 拒绝非 private/team_group 来源 type=${source.type} channel=${sourceChannelId}`,
      );
      return true;
    }
    // payload.agentId 缺失 → 经 sessionId（平台主键）反查 Session.agentId（定位流式消息归属）
    if (!agentId && sessionId) {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: { agentId: true },
      });
      agentId = session?.agentId;
    }
    // 群聊触发（来源 team_group）→ 处理过程落该成员的 team 私聊频道
    // （内心独白）；私聊触发来源本就是 private，反查结果一致。反查失败回退来源
    // 频道（兼容无私聊场景）。Todo 7 team-only：任务只作归因数据，不再按任务查
    // 私聊频道；同成员多任务/多实例按 teamMemberId 精确匹配各自私聊频道。
    const privateTarget =
      teamIdOfSession && teamMemberIdOfSession
        ? await this.prisma.chatChannel.findFirst({
            where: {
              teamId: teamIdOfSession,
              teamMemberId: teamMemberIdOfSession,
              type: CHANNEL_TYPE.private,
            },
            select: { id: true, type: true },
          })
        : null;
    // 群聊回复只经 MCP group_post 工具直发：群聊触发的流式处理过程仅落该 agent 的
    // private 会话频道（内心独白）；任务未创建该 agent private 频道（仅群频道）
    // → 跳过落库，不把流式中间态写进群聊（曾致群聊每人 3 条：
    // ACK / 流式处理过程 / 工具直发）。私聊来源或有 private 频道时行为不变。
    if (source.type === CHANNEL_TYPE.team_group && privateTarget === null) {
      this.logger.debug(
        `[ingress] message.part.delta 群聊触发且无 private 频道，跳过落库（taskId=${taskId} teamId=${teamIdOfSession} agentId=${agentId ?? '-'})`,
      );
      return true;
    }
    const target = privateTarget ?? source;
    const channelId = target.id;
    // 注入提示防护：worker 异常时会把服务端注入的整段用户提示当流式增量回送，
    // 该 part 会污染 agent 处理行并被 UI 当成 agent 正文。此处先剔除注入提示
    // part，保证它既不建行也不累积进已有 processing 行（终态/读取期另有清洗）。
    // 存储形态边界：worker 上送的是 vteam 内部形态的 `parts[]`；若送来的是 v2
    // 形态的 `content[]`（未来写入方 / 半迁移行），整包过边界归一后再落库。
    const rawParts =
      raw.parts !== undefined
        ? raw.parts
        : raw.content !== undefined
          ? { content: raw.content }
          : [];
    const kept = stripInjectedPromptParts(normalizeParts(rawParts));
    if (kept.length === 0) {
      // 无保留 parts（纯非对象条目）→ 中间态无内容，不落库不广播
      this.logger.debug(
        `[ingress] message.part.delta 无保留 parts，跳过（channel=${channelId}）`,
      );
      return true;
    }
    // 落库段（两段式定位：先查 processing 主键，再按主键读 content → update/create）
    // 按定位身份串行化：worker 不 await 连发 delta 时，并发的查无行→create 会各建一条
    // processing 行（重复独白消息）。
    const streamKey = `${channelId}|${agentId ?? ''}`;
    const row = await this.runPartDeltaExclusive(streamKey, async () => {
      const cached = this.assemblingMessages.get(streamKey);
      if (cached) {
        if (!hasRenderableContent(kept)) {
          this.logger.debug(
            `[ingress] message.part.delta(cached) 增量无可渲染内容，不追加 message=${cached.messageId}（channel=${channelId}）`,
          );
          return null;
        }
        const merged = mergePartsById(cached.parts, kept, {
          monotonicText: true,
        });
        const content = {
          text: concatText(merged),
          parts: merged,
        } as Prisma.InputJsonValue;
        // 节流：窗口内至多落库一次。跳过的 delta 只更新内存组装态并置 dirty，
        // 落库由「窗口到期后的下一次 delta / 终态 flush / 淘汰前 flush」补上
        // ——DB 不会永久滞后于内存（见 flushAndDropDeltaStream / flushEvictedStream）。
        if (Date.now() - cached.lastFlushAt < DELTA_PERSIST_INTERVAL_MS) {
          const nextEntry: AssemblingEntry = {
            ...cached,
            parts: merged,
            dirty: true,
          };
          this.scheduleThrottledFlush(streamKey, nextEntry);
          this.cacheAssembled(streamKey, nextEntry);
          this.logger.debug(
            `[ingress] message.part.delta(cached) 节流跳过落库 message=${cached.messageId} parts=${kept.length}（${DELTA_PERSIST_INTERVAL_MS}ms 窗口内，未落库尾段待 flush，workerId=${dto.workerId}）`,
          );
          // 广播一帧都不能少：message 标识字段取上次落库返回的真实行（不含 content），
          // delta 仅本次增量 kept → 与逐 delta 落库时的增量帧同形，前端逐字不变。
          return cached.row;
        }
        if (cached.flushTimer) {
          clearTimeout(cached.flushTimer);
          cached.flushTimer = undefined;
        }
        const updated = await this.prisma.message.update({
          where: { id: cached.messageId },
          data: { content },
        });
        this.cacheAssembled(streamKey, {
          messageId: cached.messageId,
          parts: merged,
          dirty: false,
          lastFlushAt: Date.now(),
          row: updated,
        });
        this.logger.debug(
          `[ingress] message.part.delta(cached) 累积更新 message=${cached.messageId} parts=${kept.length}（workerId=${dto.workerId}）`,
        );
        return updated;
      }
      // 先只定位最新 processing 行的主键，再按主键取 content。
      // 不能 findFirst({ select: { id, content }, orderBy: createdAt })：长会话的
      // content.parts 可达数十 MB，MySQL 会把大 JSON 带入排序缓冲区并报 1038
      // Out of sort memory，导致每个 delta 都失败、页面完全收不到流式广播。
      const existingId = await this.prisma.message.findFirst({
        where: {
          channelId,
          senderType: SENDER_TYPE.agent,
          status: MESSAGE_STATUS.processing,
          ...(agentId ? { senderId: agentId } : {}),
        },
        orderBy: { id: 'desc' },
        select: { id: true },
      });
      const existingContent = existingId
        ? await this.prisma.message.findUnique({
            where: { id: existingId.id },
            select: { content: true },
          })
        : null;
      const hasExisting =
        existingId && existingContent
          ? { id: existingId.id, content: existingContent.content }
          : null;
      // MISS 分支**不节流、必落库**：它每进程每条流只走一次（重建缓存项 + 广播需要
      // 一行真实 DB 行的标识字段），且它是「缓存丢失后以 DB 为权威重新定位」的唯一入口——
      // 这里必须写，才能保证刚回读的累积内容与本次增量一起成为新的权威。
      // 只含 step-start/step-finish 等前端不渲染片段的增量：
      // - 无 processing 行 → 不建行（否则消息开始时就落一条 UI 上的空消息）；
      // - 已有行 → 不追加（避免内容被噪声撑大、终态化后仍无可渲染内容）。
      if (!hasExisting && !hasRenderableContent(kept)) {
        this.logger.debug(
          `[ingress] message.part.delta 增量无可渲染内容且无 processing 行，跳过（channel=${channelId}）`,
        );
        return null;
      }
      if (hasExisting && !hasRenderableContent(kept)) {
        this.logger.debug(
          `[ingress] message.part.delta 增量无可渲染内容，不追加 message=${hasExisting.id}（channel=${channelId}）`,
        );
        return null;
      }
      if (hasExisting) {
        const oldContent = (hasExisting.content ?? {}) as Record<
          string,
          unknown
        >;
        // 同 part.id 的新快照原地替换旧快照（worker 重发状态变化后同一 id 会重复上送；
        // 无条件追加会让一次工具调用在 content.parts 里堆出多份快照）。`monotonicText`
        // 单调守卫：同 id 的 text/reasoning 快照不得回退（更短/无包含关系 → 丢弃，
        // 保留更长旧快照）——修流式文本「出现→消失→再出现」的回退闪烁。
        // 存储形态边界：整行 content 过边界（v1 形 `parts[]` 透传；v2 形 `content[]`
        // 归一）——否则读到 v2 形行时旧内容会被当成空集而**静默丢失**。
        const merged = mergePartsById(normalizeParts(oldContent), kept, {
          monotonicText: true,
        });
        const updated = await this.prisma.message.update({
          where: { id: hasExisting.id },
          data: {
            content: {
              text: concatText(merged),
              parts: merged,
            } as Prisma.InputJsonValue,
          },
        });
        this.cacheAssembled(streamKey, {
          messageId: hasExisting.id,
          parts: merged,
          dirty: false,
          lastFlushAt: Date.now(),
          row: updated,
        });
        this.logger.debug(
          `[ingress] message.part.delta 累积更新 message=${hasExisting.id} parts=${kept.length}（workerId=${dto.workerId}）`,
        );
        return updated;
      }
      const created = await this.prisma.message.create({
        data: {
          id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
          channelId,
          senderType: SENDER_TYPE.agent,
          senderId: agentId ?? null,
          senderInstanceId: deltaSenderInstanceId ?? null,
          content: {
            text: concatText(kept),
            parts: kept,
          } as Prisma.InputJsonValue,
          mentions: null,
          status: MESSAGE_STATUS.processing,
        },
      });
      this.cacheAssembled(streamKey, {
        messageId: created.id,
        parts: kept,
        dirty: false,
        lastFlushAt: Date.now(),
        row: created,
      });
      this.logger.debug(
        `[ingress] message.part.delta 新建 processing message=${created.id} parts=${kept.length}（workerId=${dto.workerId}）`,
      );
      return created;
    });
    if (!row) {
      return true;
    }
    // SSE 增量契约（deltaOnly）：message 仅携带行标识/归属/状态，不含 content /
    // mentions / 累积 parts，避免每帧把全量累积消息塞进 SSE 导致带宽随输出线性放大
    // （实测 48min ~800MB 流量）。前端按 message.id 定位行，用 delta 增量追加渲染。
    await this.realtime.emit(
      EVENT_TYPES.MESSAGE_PART_DELTA,
      {
        message: {
          id: row.id,
          channelId: row.channelId,
          senderType: row.senderType,
          senderId: row.senderId,
          senderInstanceId: row.senderInstanceId,
          status: row.status, // 'processing'
          createdAt: row.createdAt.toISOString(),
        },
        delta: kept, // 仅本次增量 parts（normalizeParts + stripInjectedPromptParts 后的 kept）
        deltaOnly: true, // 显式判别字段
      },
      { type: 'channel', id: channelId },
    );
    // 判死 watchdog：delta 落库+广播成功 = 活跃输出 → 刷新 idle 计时（有活动不误杀）
    this.touchSessionActivity({ type: 'message.part.delta', sessionId });
    this.notify(this.sessionActivityCallbacks, {
      type: 'message.part.delta',
      sessionId,
      taskId,
      agentId: agentId ?? this.str(raw.agentId),
    });
    return true;
  }

  /**
   * 计算 message.part.delta 组装态缓存键（= 落库目标频道 + 定位 agentId），与
   * handleMessagePartDelta 的落库键一致，供 task.completed 精准失效同一流式消息。
   * 解析不出（缺 channelId / 频道不存在或非 private/team_group）→ null（该 delta 不会
   * 建缓存项，无从失效）。读失败吞错返 null（失效尽力而为）。
   */
  private async resolveDeltaStreamKey(
    sourceChannelId: string | undefined,
    sessionIdRaw: string | undefined,
    workerId?: string,
    taskId?: string,
    agentIdRaw?: string,
  ): Promise<string | null> {
    try {
      if (!sourceChannelId) {
        return null;
      }
      const source = await this.prisma.chatChannel.findUnique({
        where: { id: sourceChannelId },
        select: { id: true, type: true },
      });
      if (
        !source ||
        (source.type !== CHANNEL_TYPE.private &&
          source.type !== CHANNEL_TYPE.team_group)
      ) {
        return null;
      }
      const sessionId = await this.resolvePlatformSessionId(
        sessionIdRaw,
        workerId,
        taskId,
        agentIdRaw,
      );
      if (sessionId === null) {
        return null;
      }
      let agentId = agentIdRaw;
      if (!agentId && sessionId) {
        const session = await this.prisma.session.findUnique({
          where: { id: sessionId },
          select: { agentId: true },
        });
        agentId = session?.agentId;
      }
      let targetChannelId = source.id;
      if (sessionId) {
        const sRow = await this.prisma.session.findUnique({
          where: { id: sessionId },
          select: { teamId: true, teamMemberId: true },
        });
        const teamId = (sRow as { teamId?: string | null })?.teamId ?? null;
        const teamMemberId =
          (sRow as { teamMemberId?: string | null })?.teamMemberId ?? null;
        if (source.type === CHANNEL_TYPE.team_group && teamId && teamMemberId) {
          const privateTarget = await this.prisma.chatChannel.findFirst({
            where: { teamId, teamMemberId, type: CHANNEL_TYPE.private },
            select: { id: true },
          });
          if (privateTarget) {
            targetChannelId = privateTarget.id;
          }
        }
      }
      return `${targetChannelId}|${agentId ?? ''}`;
    } catch {
      return null;
    }
  }

  /**
   * 按 key 串行执行（同一 key 的前一个任务结束后才启动下一个）。前序失败不阻断后序，
   * 队尾出链后清理 key（防内存泄漏）。
   */
  private runPartDeltaExclusive<T>(
    key: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = this.partDeltaChains.get(key) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.partDeltaChains.set(key, tail);
    void tail.then(() => {
      if (this.partDeltaChains.get(key) === tail) {
        this.partDeltaChains.delete(key);
      }
    });
    return run;
  }

  /**
   * 节流窗口到期后自动补写 dirty 尾段（长工具/长等待期间没有后续 delta 也不会永久滞后）。
   * 回调内从 map 取最新条目并走该键的串行链，保证不与并发 delta / 终态 flush 乱序。
   */
  private scheduleThrottledFlush(
    streamKey: string,
    entry: AssemblingEntry,
  ): void {
    if (entry.flushTimer) {
      return;
    }
    const elapsed = Math.max(0, Date.now() - entry.lastFlushAt);
    const delay = Math.max(1, DELTA_PERSIST_INTERVAL_MS - elapsed);
    const timer = setTimeout(() => {
      const currentAtFire = this.assemblingMessages.get(streamKey);
      if (currentAtFire && currentAtFire.flushTimer === timer) {
        currentAtFire.flushTimer = undefined;
      }
      void this.runPartDeltaExclusive(streamKey, async () => {
        const latest = this.assemblingMessages.get(streamKey);
        if (!latest || !latest.dirty) {
          return;
        }
        try {
          await this.flushAssembled(latest, true);
          latest.dirty = false;
          latest.lastFlushAt = Date.now();
          this.logger.debug(
            `[ingress] 节流尾段定时 flush message=${latest.messageId} parts=${latest.parts.length}（stream=${streamKey}）`,
          );
        } catch (err) {
          this.logger.error(
            `[ingress] 节流尾段定时 flush 失败 message=${latest.messageId}（stream=${streamKey}）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    }, delay);
    timer.unref?.();
    entry.flushTimer = timer;
  }

  private cacheAssembled(streamKey: string, entry: AssemblingEntry): void {
    this.assemblingMessages.set(streamKey, entry);
    if (this.assemblingMessages.size > ASSEMBLING_CACHE_MAX) {
      const oldest = this.assemblingMessages.keys().next().value;
      if (oldest !== undefined && oldest !== streamKey) {
        const evicting = this.assemblingMessages.get(oldest);
        this.assemblingMessages.delete(oldest);
        if (evicting) {
          this.flushEvictedStream(oldest, evicting);
        }
      }
    }
  }

  /**
   * 把组装态**全量**写回 messages 行（补写节流窗口内跳过的尾段）。
   *
   * `guarded=true` 走 `updateMany` 且带 `status=processing` 守卫：行已被终态化
   * （failed/sent）或已删除 → 0 行不写。用于**顺序不可控**的路径（淘汰前 flush /
   * dispatcher 判死清扫钩子 invalidateDeltaStream）——那些调用方可能已经把行标了
   * failed，无守卫补写会把已终态行覆盖成流式内容（D1/D2 同型腐败，有测例钳制）。
   * `guarded=false` 走 `message.update`，调用方已保证先于 dispatcher 终态化
   * （task.completed / agent.status{error} 都在 notify 回调之前 await 本 flush）。
   *
   * 返回值 = 是否真的写了行（guarded 时 count>0）。
   */
  private async flushAssembled(
    entry: AssemblingEntry,
    guarded: boolean,
  ): Promise<boolean> {
    const content = {
      text: concatText(entry.parts),
      parts: entry.parts,
    } as Prisma.InputJsonValue;
    if (guarded) {
      const res = await this.prisma.message.updateMany({
        where: { id: entry.messageId, status: MESSAGE_STATUS.processing },
        data: { content },
      });
      return res.count > 0;
    }
    await this.prisma.message.update({
      where: { id: entry.messageId },
      data: { content },
    });
    return true;
  }

  /**
   * 终态强制 flush + 失效组装态缓存（task.completed / agent.status{error} 两条有序终态路径）。
   *
   * 为什么必须 flush：节流窗口内跳过的 delta 只活在内存组装态里，DB 行停在上一次
   * 落库的内容；终态不补写 → 用户消息在 DB 里被永久截断（SSE 帧是全的，但 REST
   * 历史 / 刷新后少一截）。
   *
   * 顺序保证：整段跑在该流式键的串行链上——在途 delta 的写先落地，本 flush 才拿得到
   * 最新组装态；失效（delete）也在链内完成，排队中的同键 delta 必然排在其后 MISS
   * 回读，不会撞上「已 flush 未失效」的中间态。
   */
  private async flushAndDropDeltaStream(streamKey: string): Promise<void> {
    await this.runPartDeltaExclusive(streamKey, async () => {
      const entry = this.assemblingMessages.get(streamKey);
      if (!entry) {
        return;
      }
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = undefined;
      }
      if (entry.dirty) {
        try {
          await this.flushAssembled(entry, false);
          this.logger.log(
            `[ingress] 终态 flush 补写未落库尾段 message=${entry.messageId} parts=${entry.parts.length}（stream=${streamKey}）`,
          );
        } catch (err) {
          // 落库失败不阻断终态流转（事件回流尽力而为）；缓存项仍按终态纪律失效，
          // 防止后续 delta 命中并对已被 dispatcher 终态化的行 message.update。
          this.logger.error(
            `[ingress] 终态 flush 失败 message=${entry.messageId}（stream=${streamKey}）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      this.assemblingMessages.delete(streamKey);
    });
  }

  /**
   * 淘汰前 flush（ASSEMBLING_CACHE_MAX 有界淘汰的唯一安全出口）。
   *
   * 为什么必须 flush：节流让 DB 滞后于内存组装态，而 MISS 分支是**从 DB 回读**累积
   * 内容再合并。带病（dirty）条目被静默丢弃 → 下一条同键 delta 走 MISS 时从缺了中段
   * 的 DB 行继续合并 → 中段被永久丢弃（本任务要堵的第二个洞）。
   *
   * 为什么安全：整段跑在被淘汰键**自己**的串行链上——链尚未自清理前到达的同键 delta
   * 会排在本 flush 之后，其 MISS 回读必然看到已补写的全量内容；链已自清理则说明 flush
   * 早已落地。用 guarded（status=processing）写：该流若已被终态化/删除，补写 0 行，
   * 绝不用流式内容覆盖已 failed 行。
   */
  private flushEvictedStream(streamKey: string, entry: AssemblingEntry): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
    }
    if (!entry.dirty) {
      return;
    }
    void this.runPartDeltaExclusive(streamKey, async () => {
      try {
        const persisted = await this.flushAssembled(entry, true);
        this.logger.log(
          `[ingress] 淘汰前 flush stream=${streamKey} message=${entry.messageId} parts=${entry.parts.length} persisted=${persisted}`,
        );
      } catch (err) {
        // 写失败只记错误并放弃该尾段，**不**把条目放回缓存：那会让后续 delta 命中缓存后
        // 对可能已被终态化的行 message.update，反而打开 D1/D2 腐败面。
        this.logger.error(
          `[ingress] 淘汰前 flush 失败（放弃未落库尾段）stream=${streamKey} message=${entry.messageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  /**
   * 供 WorkerDispatcher 终态清扫失效该流式键的组装态缓存（公开方法，dispatcher 是唯一调用方）。
   * 键口径与 handleMessagePartDelta 的定位键 / resolveDeltaStreamKey 完全一致：
   * `<落库目标频道>|<agentId>`。
   *
   * 为什么需要它：ingress 自身只在 task.completed / agent.status{error} 两个终态失效缓存，
   * 而第三条终态路径**不经过 ingress**——worker 崩溃或静默 watchdog 判死
   * （markSessionIdleDead，只写 Session.status=failed 并 best-effort abort，无任何回流事件），
   * 用户重试时 dispatcher 的重派清扫把上一轮残留 processing 行标 failed（或删除空行）。
   * 若缓存项残留，重试轮首 delta 命中它即对**已 failed / 已删除**的消息行 message.update
   * （与 D1 同型的 correctness 缺陷）。
   *
   * 节流后的终态 flush：带病（dirty）条目被丢弃前先补写未落库尾段。本方法是**同步**钩子
   * 且无法与调用方（worker-dispatcher stale-row sweep）的「标 failed / 删除」定序，故补写
   * 用 guarded（status=processing）形式——行已终态则 0 行不写，绝不会把已 failed 行覆盖成
   * 流式内容；补写跑在该键自己的串行链上，在途 delta 的写先落地、后续同键 delta 的 MISS
   * 回读也看得到本次补写。写失败只记错误并放弃该尾段（不把条目放回缓存，理由同
   * flushEvictedStream：避免后续 delta 命中缓存后 update 可能已终态的行）。
   *
   * 刻意不含 partDeltaChains：该 Map 每条链尾 settle 后即自清理（runPartDeltaExclusive），
   * 不存在跨轮残留；且在途 delta 执行中删键会解除同一键的串行化，重新打开
   * findFirst→create 的 check-then-act 竞态（重复 processing 行）。
   */
  invalidateDeltaStream(channelId: string, agentId: string | null): void {
    const streamKey = `${channelId}|${agentId ?? ''}`;
    const entry = this.assemblingMessages.get(streamKey);
    this.assemblingMessages.delete(streamKey);
    if (entry?.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
    }
    if (!entry?.dirty) {
      return;
    }
    const captured = entry;
    void this.runPartDeltaExclusive(streamKey, async () => {
      try {
        const persisted = await this.flushAssembled(captured, true);
        this.logger.log(
          `[ingress] 判死清扫 flush stream=${streamKey} message=${captured.messageId} parts=${captured.parts.length} persisted=${persisted}`,
        );
      } catch (err) {
        this.logger.error(
          `[ingress] 判死清扫 flush 失败（放弃未落库尾段）stream=${streamKey} message=${captured.messageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  /**
   * task.completed：最高优先级事件。解析 step-finish 负载 → 通知全部注册回调
   * （T10 WorkerDispatcher 注册 handler 做落库+广播 chat.message.new+emitFinal——
   * D5 明确落库归 WorkerDispatcher，Ingress 只做转发，防双写）。
   */
  private async handleTaskCompleted(dto: WorkerEventDto): Promise<boolean> {
    const raw = dto.payload as Record<string, unknown>;
    // T9：先归一 sessionId；旧 worker 迁移后的迟到 task.completed 直接丢弃（不 flush、
    // 不通知回调、不触发落库/广播）。
    const sessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (sessionId === null) {
      return true;
    }
    // 终态事件：本轮流式已结束，先补写未落库尾段再精准失效其组装态缓存（同
    // resolveDeltaStreamKey 键）——下一条流式首 delta 重新以 DB 定位，防止命中已终态化
    // 消息的 messageId 并 update 到 sent。
    // 节流后追加「先 flush 再失效」（flushAndDropDeltaStream）：窗口内跳过的增量只在
    // 内存组装态里，直接 delete 会把它们永久丢掉 → 用户消息在 DB 里被截断。本方法在
    // notify（dispatcher 落库终态 + 广播 chat.message.new）之前 await，顺序确定，
    // 用无守卫的 message.update。
    const doneStreamKey = await this.resolveDeltaStreamKey(
      this.str(raw.channelId),
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (doneStreamKey) {
      await this.flushAndDropDeltaStream(doneStreamKey);
    }
    // wave1 对齐：sessionId 已在方法入口归一（s_ 前缀透传；ses_ 前缀 opencode 会话 id
    // 经 instanceRef 反查映射；查不到留空，由回调内 sessionId 反查 agentId 的兜底逻辑接管）。
    // F3 缺陷②：ses_ 反查未命中（worker 404 重建新会话）→ 回写 instanceRef 后返回平台
    // 主键，保证回调侧 sessionId 反查 agentId 也能命中。
    const payload: TaskCompletedPayload = {
      taskId: this.str(raw.taskId),
      agentId: this.str(raw.agentId),
      sessionId,
      // 执行注册注销用（dispatcher unregisterExecution 需定位 worker:task 活跃记录）
      workerId: dto.workerId,
      // wave1 对齐：channelId 透传（worker 执行端点 ctx 上送）——dispatcher
      // resolveChannel 群聊优先依赖它（1320cbe）；此前 ingress 丢弃导致群聊回复误落私聊。
      channelId: this.str(raw.channelId),
      text: this.str(raw.text),
      parts: raw.parts,
      tokens: raw.tokens,
      cost: typeof raw.cost === 'number' ? raw.cost : undefined,
      // 用量口径模型标识透传（worker ctx 的 providerID/modelID）：Wave 1 只声明了本类型，
      // 真正把字段搬进 payload 属 usage-sink 的消费侧——不搬则 dispatcher 永远读不到，
      // 全表 model 恒为 'unknown'，模型维度失效。
      model: this.str(raw.model),
      artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : undefined,
    };
    this.logger.log(
      `[ingress] task.completed workerId=${dto.workerId} taskId=${payload.taskId ?? '-'} agentId=${payload.agentId ?? '-'}`,
    );
    // 判死 watchdog：完成回流 = 本轮结束（dispatcher 停止 idle 追踪，防完成后再误判死）
    this.touchSessionActivity({
      type: 'task.completed',
      sessionId: payload.sessionId,
    });
    this.notify(this.sessionActivityCallbacks, {
      type: 'task.completed',
      sessionId: payload.sessionId,
      taskId: payload.taskId,
      agentId: payload.agentId,
    });
    this.notify(this.taskCompletedCallbacks, payload);
    return true;
  }

  /**
   * git.op：git 工具执行审计（17 篇 §8.2）→ task_events 落库。
   * payload 解析：taskId/agentId/action/repo_url/exit/error；metadata Json 存
   * agent/repo_url/action/exit/error，时间由 task_events.createdAt 承载。
   * taskId 或 action 缺失 → 跳过（审计事件无主键无法落库）；落库失败吞错记 warn
   * （对齐 session.updated 模式，controller 恒定 202，审计尽力而为）。
   */
  /**
   * audit.log：worker 侧模型错误审计事件 → audit_logs 留痕（best-effort）。
   * actor 固定为 worker（dto.workerId）；session 若为 opencode ses_ 尝试映射平台 s_。
   */
  private async handleAuditLog(dto: WorkerEventDto): Promise<boolean> {
    const raw = dto.payload as Record<string, unknown>;
    const action = this.str(raw.action);
    if (!action) {
      this.logger.debug(
        `[ingress] audit.log 缺 action，跳过（workerId=${dto.workerId}）`,
      );
      return true;
    }
    if (!this.auditLogs) {
      this.logger.debug(
        `[ingress] audit.log 未注入 AuditLogsService，跳过落库 action=${action}`,
      );
      return true;
    }
    const metadataRaw =
      raw.metadata !== null &&
      typeof raw.metadata === 'object' &&
      !Array.isArray(raw.metadata)
        ? (raw.metadata as Record<string, unknown>)
        : {};
    const sessionRaw =
      this.str(raw.sessionId) ?? this.str(metadataRaw.sessionId);
    const taskId = this.str(metadataRaw.taskId);
    const agentId = this.str(metadataRaw.agentId);
    const platformSessionId = sessionRaw
      ? await this.resolvePlatformSessionId(
          sessionRaw,
          dto.workerId,
          taskId,
          agentId,
        ).catch(() => undefined)
      : undefined;
    if (platformSessionId === null) {
      return true;
    }
    const rawTarget = this.str(raw.target);
    const target = platformSessionId
      ? rawTarget && !rawTarget.startsWith('session:')
        ? rawTarget
        : `session:${platformSessionId}`
      : (rawTarget ?? (sessionRaw ? `session:${sessionRaw}` : '-'));
    const metadata: Record<string, unknown> = {
      ...metadataRaw,
      ...(platformSessionId
        ? { sessionId: platformSessionId, workerSessionId: sessionRaw }
        : sessionRaw
          ? { sessionId: sessionRaw }
          : {}),
    };
    await this.auditLogs.recordBestEffort({
      category: this.str(raw.category) ?? 'worker_error',
      action,
      severity: this.str(raw.severity) ?? 'warning',
      actorType: 'worker',
      actorId: dto.workerId,
      target,
      summary: this.str(raw.summary) ?? action,
      metadata,
    });
    this.logger.log(
      `[ingress] audit.log 落库 action=${action} workerId=${dto.workerId} target=${target}`,
    );
    return true;
  }

  private async handleGitOp(dto: WorkerEventDto): Promise<boolean> {
    const raw = dto.payload as Record<string, unknown>;
    const taskId = this.str(raw.taskId);
    const action = this.str(raw.action);
    const agentId = this.str(raw.agentId);
    const repoUrl = this.str(raw.repo_url);
    const error = this.str(raw.error);
    const exit = typeof raw.exit === 'number' ? raw.exit : undefined;

    if (!taskId || !action) {
      this.logger.debug(
        `[ingress] git.op 缺 taskId/action，跳过（workerId=${dto.workerId}）`,
      );
      return true;
    }
    const metadata: Prisma.InputJsonValue = {
      ...(agentId ? { agent: agentId } : {}),
      ...(repoUrl ? { repo_url: repoUrl } : {}),
      action,
      ...(exit !== undefined ? { exit } : {}),
      ...(error ? { error } : {}),
    };
    try {
      await this.prisma.taskEvent.create({
        data: {
          id: await this.idGen.nextId(TASK_EVENT_ID_PREFIX),
          taskId,
          eventType: 'git.op',
          fromStatus: null,
          toStatus: null,
          actorType: 'agent',
          actorId: agentId ?? null,
          metadata,
        },
      });
      this.logger.log(
        `[ingress] git.op 落库 taskId=${taskId} action=${action} exit=${exit ?? '-'} workerId=${dto.workerId}`,
      );
    } catch (err) {
      this.logger.warn(
        `[ingress] git.op 落库失败（taskId=${taskId} action=${action}）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return true;
  }

  /**
   * session.question / session.permission：模型提问或工具权限确认 → AgentQuestion 落库 + emit。
   * - requestId（kind=question）/ permissionId（kind=permission）为 AgentQuestion.requestId 唯一键；
   *   upsert 幂等：已存在且非 pending（已答复/拒绝）→ 跳过（不覆盖终态）；pending → 更新 content。
   * - sessionId 统一经 resolvePlatformSessionId 归一为平台主键（s_ 前缀）落库；taskId/agentId 缺失时
   *   从 Session 反查（worker 事件透传的 ses_ 会话 id 反查命中率更高，反查不到用 payload 值）。
   * - emit AGENT_QUESTION（scope=task/team；团队会话 payload 补 `team:<teamId>` 与顶层 teamId）：
   *   payload = AgentQuestion DTO + taskId/agentId/teamId，前端弹窗。
   */
  private async handleAgentQuestion(dto: WorkerEventDto): Promise<boolean> {
    const raw = dto.payload as SessionQuestionPayload &
      SessionPermissionPayload;
    const kind = dto.type === 'session.question' ? 'question' : 'permission';
    const requestId =
      kind === 'question'
        ? this.str(raw.requestId)
        : this.str(raw.permissionId);
    if (!requestId) {
      this.logger.debug(
        `[ingress] ${dto.type} 缺 ${kind === 'question' ? 'requestId' : 'permissionId'}，跳过（workerId=${dto.workerId}）`,
      );
      return true;
    }
    // sessionId 归一：s_ 前缀直接透传；ses_ 前缀（opencode 会话 id）经 instanceRef 反查平台
    // 主键。反查失败**不丢弃**——落库保留原始 ses_ id（reply 时直接传给 worker 调 serve），
    // taskId/agentId 用 payload 值（worker 上送透传）。同 worker 多 running 会话时反查不唯一
    // 会失败（adoptNewInstanceRef 放弃回写），此时必须走 payload 兜底，否则事件静默丢失。
    const sessionId = await this.resolvePlatformSessionId(
      this.str(raw.sessionId),
      dto.workerId,
      this.str(raw.taskId),
      this.str(raw.agentId),
    );
    if (sessionId === null) {
      return true;
    }
    const storeSessionId = sessionId ?? this.str(raw.sessionId);
    if (!storeSessionId) {
      this.logger.debug(
        `[ingress] ${dto.type} 会话 ${this.str(raw.sessionId) ?? '-'} 缺失，跳过（workerId=${dto.workerId}）`,
      );
      return true;
    }
    let taskId = this.str(raw.taskId);
    let agentId = this.str(raw.agentId);
    // 团队域恒需解析：团队会话 payload.taskId 为空 → emit scope、managedMode、payload
    // taskId 三处都依赖 session.teamId；任务态会话行为不变（scope 仍按 taskId 发 task 域）。
    let teamId: string | null = null;
    // 请求方团队成员 id：与 QuestionsService.toDtos 的「主 Agent 自环降级」判据同源。
    let requesterMemberId: string | null = null;
    if (sessionId) {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: {
          taskId: true,
          agentId: true,
          teamId: true,
          teamMemberId: true,
        },
      });
      taskId = taskId ?? session?.taskId;
      agentId = agentId ?? session?.agentId;
      teamId = session?.teamId ?? null;
      requesterMemberId = session?.teamMemberId ?? null;
    }
    const content: Prisma.InputJsonValue =
      kind === 'question'
        ? { questions: Array.isArray(raw.questions) ? raw.questions : [] }
        : {
            title: this.str(raw.title) ?? raw.type ?? 'permission',
            pattern: raw.pattern ?? null,
            type: raw.type ?? '',
          };
    const existing = await this.prisma.agentQuestion.findUnique({
      where: { requestId },
      select: { id: true, status: true },
    });
    if (existing && existing.status !== 'pending') {
      this.logger.debug(
        `[ingress] ${dto.type} requestId=${requestId} 已终态（${existing.status}），跳过重复上报`,
      );
      return true;
    }
    let row: { id: string; status: string };
    if (existing) {
      row = await this.prisma.agentQuestion.update({
        where: { id: existing.id },
        data: { content },
        select: { id: true, status: true },
      });
    } else {
      row = await this.prisma.agentQuestion.create({
        data: {
          id: await this.idGen.nextId('aq'),
          requestId,
          sessionId: storeSessionId,
          taskId: taskId ?? '',
          agentId: agentId ?? '',
          kind,
          content,
          status: 'pending',
        },
        select: { id: true, status: true },
      });
    }
    this.logger.log(
      `[ingress] ${dto.type} 落库 requestId=${requestId} session=${storeSessionId} kind=${kind}（workerId=${dto.workerId}）`,
    );
    // 托管模式检测：团队 managedMode=true → 请求改由主 Agent 确认（前端不弹窗）。
    // payload 带 managed 标记（TaskProgressionScheduler 订阅 realtime bus 据此 dispatch 给主 Agent），
    // question.managedMode 供 GET /questions 补拉路径前端过滤弹窗。
    //
    // ⚠️ **主 Agent 自己发起的请求必须失效（否则死锁）**：托管语义是「主 Agent 代用户确认」，
    // 而主 Agent 无法自确认（QUESTION_SELF_CONFIRMATION_FORBIDDEN）⇒ 若仍带 managedMode，
    // 前端按它把弹窗过滤掉、调度器又因自环改走企业微信卡片（团队无企微渠道时卡片根本不发）
    // ⇒ 用户永远看不到弹窗、serve 侧权限请求永久 pending、会话挂死到 30min 惰性过期也解不开。
    // 实测（k8s tm_0000000004 worker-37）：PM 自身 external_directory 权限 aq_0000000488
    // 19:14 触发 → 19:57 打开页面才被看到，工具挂 2608s。
    //
    // 判据与 QuestionsService.toDtos 严格同源（两处必须同时降级，否则「刷新才弹窗」复现：
    // toDtos 走 GET /questions 已降级、ingress 走实时帧未降级 ⇒ 只有刷新才看得见）。
    const managedMode = teamId
      ? await this.managedModeForRequester(teamId, requesterMemberId)
      : taskId
        ? await this.teamManagedModeOfTask(taskId, requesterMemberId)
        : false;
    // 团队会话（payload.taskId 空）补 `team:<teamId>` 与顶层 teamId，且 scope 发 team 域：
    // ① use-sse 的 team: 段按 payload.taskId==='team:<id>' 契约匹配（dispatcher 侧同形状），
    //    缺它前端 scope 过滤必丢帧；② global 域经 payload.taskId 反查任务归属团队，空 taskId
    //    → teamId=null → scope=all 可见性谓词（teamId 非空且可见）直接丢帧——两处均导致
    //    团队会话权限/问题事件在浏览器端完全不展示（k8s 实测 pending per_* 行落库但前端无感）。
    const payloadTaskId = taskId || (teamId ? `team:${teamId}` : null);
    const scope: RealtimeScope = taskId
      ? { type: 'task', id: taskId }
      : teamId
        ? { type: 'team', id: teamId }
        : { type: 'global' };
    // ---- 主 Agent 自环权限：自动放行（不再等人）----
    // 为什么必须自动放行而不能只弹窗：托管模式下「主 Agent 代用户确认」对主 Agent 本人
    // 不成立（自确认被 QUESTION_SELF_CONFIRMATION_FORBIDDEN 拒），而人类大概率不会盯着
    // 页面（线上 44min/37min 两次挂死就是这么发生的：serve 侧 pending 一直等到用户打开
    // opencode 页面才被松手）。故对**发起者 == 团队主 Agent 的 permission 请求**：
    // 直接 permissionReply(always) 并在团队群聊留 system 痕迹（谁、什么动作、什么资源），
    // 使越权动作事后可见。作用域严格限定：其它成员的请求仍走「主 Agent 确认」原路。
    // question 类不自动放行——替模型编造答案不是「批准」语义，那不是本修复的范围。
    const autoAllowed = await this.autoAllowMainAgentPermission({
      row,
      requestId,
      sessionId: storeSessionId,
      kind,
      content,
      taskId: payloadTaskId,
      teamId,
      agentId: agentId ?? null,
      requesterMemberId,
      workerId: dto.workerId,
    });
    if (autoAllowed) {
      // 行已由自动放行终态化 ⇒ 不再广播 pending 帧（否则前端弹出一个已无意义的框）。
      return true;
    }
    await this.realtime.emit(
      EVENT_TYPES.AGENT_QUESTION,
      {
        question: {
          id: row.id,
          requestId,
          sessionId: storeSessionId,
          taskId: payloadTaskId,
          agentId: agentId ?? null,
          kind,
          content,
          status: row.status,
          managedMode,
        },
        ...(managedMode ? { managed: true } : {}),
        taskId: payloadTaskId,
        teamId,
        agentId: agentId ?? null,
        sessionId: storeSessionId,
      },
      scope,
    );
    /**
     * **同步推送企微卡片**（2026-11-13 用户反馈）：企微来源的消息触发 question /
     * 权限确认时，用户应该在**企微端**看到弹窗，而不是只在 vteam web 里等。
     *
     * 此前卡片推送只有调度器自环一个调用点，成员私聊里的提问永远发不到企微。
     * best-effort：失败不阻断事件回流（前端弹窗仍然有效）。
     */
    if (this.moduleRef) {
      try {
        const dispatcher = this.moduleRef.get(MessageQuestionDispatcher, {
          strict: false,
        });
        if (dispatcher) {
          void dispatcher
            .dispatchQuestionCard(payloadTaskId ?? '', {
              id: row.id,
              requestId,
              kind,
              content,
              sessionId: storeSessionId,
            })
            .catch((err: unknown) => {
              this.logger.warn(
                `[ingress] 企微卡片推送失败 requestId=${requestId}: ${(err as Error)?.message ?? err}`,
              );
            });
        }
      } catch {
        // 容器里没有 dispatcher（单测/裁剪部署）→ 降级为「只走前端弹窗」
      }
    }
    return true;
  }

  /**
   * 主 Agent 自环权限的**自动放行**（作用域严格限定，见调用点注释）。
   *
   * 触发条件（全部满足才放行，任一不满足即原样走人工/托管路径）：
   * 1. `kind === 'permission'`（question 不自动答——替模型编答案不是批准语义）；
   * 2. 有团队归属，且请求方成员 == `team.mainAgentMemberId`（自环判据）；
   * 3. workerClient 可用（单测/缺 provider 时降级为不自动放行）。
   *
   * 放行动作：向 worker `/question-reply` 发 `response:'always'`（该 action+resource 组合
   * 后续不再重复问）→ 行终态为 resolved 并留痕 `answers={autoAllowed,...}` → 团队群聊
   * 落一条 system 消息（审计可见）→ emit resolved 收敛帧（其他页签弹窗若已弹出则关闭）。
   *
   * **失败策略**：放行失败（worker 不可达）→ 回滚为 pending 原状并返回 false，
   * 让调用方继续走正常的弹窗广播（绝不把用户唯一的可见渠道也丢掉）。
   *
   * @returns true = 已终态化（调用方不得再广播 pending 帧）；false = 未放行，按原路径继续。
   */
  private async autoAllowMainAgentPermission(input: {
    row: { id: string; status: string };
    requestId: string;
    sessionId: string;
    kind: string;
    content: Prisma.InputJsonValue;
    taskId: string | null;
    teamId: string | null;
    agentId: string | null;
    requesterMemberId: string | null;
    workerId: string;
  }): Promise<boolean> {
    if (input.kind !== 'permission') return false;
    const workerClient = this.workerClient;
    if (!workerClient) return false;
    if (!input.teamId || !input.requesterMemberId) return false;
    // 一旦 serve 真的收到 always（行已终态化），后续步骤的异常**不得**回滚成
    // 「未放行」——否则调用方会再广播一条 pending 帧，前端弹出一个其实早已放行的框，
    // 用户点了也没有意义（serve 侧权限已消费）。故用 committed 记住已生效。
    let committed = false;
    try {
      const team = (await this.prisma.team.findUnique({
        where: { id: input.teamId },
        select: { mainAgentMemberId: true },
      })) as { mainAgentMemberId?: string | null } | null;
      const isMainAgentOwn =
        !!team?.mainAgentMemberId &&
        team.mainAgentMemberId === input.requesterMemberId;
      if (!isMainAgentOwn) return false;

      // serve 侧会话 id：worker 上送的 storeSessionId 若已是 ses_ 直接用；s_ 主键则反查
      // session.instanceRef（与 QuestionsService.forwardReply 同口径）。
      const opencodeSessionId = input.sessionId.startsWith('ses_')
        ? input.sessionId
        : ((
            (await this.prisma.session.findUnique({
              where: { id: input.sessionId },
              select: { instanceRef: true },
            })) as { instanceRef?: string | null } | null
          )?.instanceRef ?? null);
      if (!opencodeSessionId) return false;
      const workerRow = (await this.prisma.worker.findUnique({
        where: { id: input.workerId },
        select: { id: true, capabilities: true },
      })) as { id: string; capabilities: unknown } | null;
      if (!workerRow) return false;

      const workerClient = this.workerClient;
      if (!workerClient) return false;
      await workerClient.permissionReply(
        { id: workerRow.id, capabilities: workerRow.capabilities },
        {
          sessionId: opencodeSessionId,
          permissionId: input.requestId,
          response: 'always',
        },
      );
      // serve 已消费该权限请求：从这里起异常不得回滚成「未放行」。
      committed = true;
      const updated = await this.prisma.agentQuestion.update({
        where: { id: input.row.id },
        data: {
          status: 'resolved',
          answers: {
            response: 'always',
            autoAllowed: true,
            reason: '主 Agent 自环权限：托管模式下无人可确认，自动放行',
          } as Prisma.InputJsonValue,
        },
      });
      this.logger.log(
        `[ingress] 主 Agent 自环权限已自动放行（always）requestId=${input.requestId} ` +
          `session=${input.sessionId} task=${input.taskId ?? '-'} agent=${input.agentId ?? '-'}`,
      );
      await this.postAutoAllowNotice(input);
      await this.realtime.emit(
        EVENT_TYPES.AGENT_QUESTION,
        {
          question: {
            id: updated.id,
            requestId: input.requestId,
            sessionId: input.sessionId,
            taskId: input.taskId,
            agentId: input.agentId,
            kind: input.kind,
            content: input.content,
            status: 'resolved',
            managedMode: false,
          },
          taskId: input.taskId,
          teamId: input.teamId,
          agentId: input.agentId,
          sessionId: input.sessionId,
          resolved: true,
        },
        input.taskId && !input.taskId.startsWith('team:')
          ? { type: 'task', id: input.taskId }
          : { type: 'team', id: input.teamId },
      );
      return true;
    } catch (err) {
      // serve 已收到 always（权限已消费）→ 仍算放行成功，绝不回落到「广播 pending 帧」。
      if (committed) {
        this.logger.warn(
          `[ingress] 权限已放行但善后步骤失败（不再回落弹窗）requestId=${input.requestId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return true;
      }
      // 放行失败 → 保持 pending 原状，交回调用方的弹窗广播（不能让唯一可见渠道也塌掉）。
      this.logger.warn(
        `[ingress] 主 Agent 自环权限自动放行失败，回落人工弹窗 requestId=${input.requestId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  /**
   * 自动放行的审计留痕：团队群聊落一条 system 消息（谁被自动放行了什么）。
   * 复用 postStallNoticeToTeamGroup 同款落库 + broadcast 形状；任何失败只 warn。
   */
  private async postAutoAllowNotice(input: {
    taskId: string | null;
    teamId: string | null;
    agentId: string | null;
    content: Prisma.InputJsonValue;
    requestId: string;
  }): Promise<void> {
    if (!input.teamId) return;
    try {
      const channel = await this.prisma.chatChannel.findFirst({
        where: {
          teamId: input.teamId,
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
        select: { id: true },
      });
      const channelId = (channel as { id?: string } | null)?.id;
      if (!channelId) return;
      const detail = (input.content ?? {}) as {
        type?: unknown;
        pattern?: unknown;
        title?: unknown;
      };
      const action =
        typeof detail.type === 'string' ? detail.type : 'permission';
      const pattern = Array.isArray(detail.pattern)
        ? detail.pattern.join('、')
        : typeof detail.pattern === 'string'
          ? detail.pattern
          : '';
      const text =
        `【自动放行】主 Agent（${input.agentId ?? '-'}）自身的权限请求已自动允许（always）：` +
        `${action}${pattern ? ` · ${pattern}` : ''}。` +
        `原因：托管模式下主 Agent 无法自确认，无人值守时会永久挂死（requestId=${input.requestId}）。` +
        '如该动作不该被允许，请在此后收紧该 Agent 的权限策略。';
      const id = await this.idGen.nextId('m');
      await this.prisma.message.create({
        data: {
          id,
          channelId,
          taskId:
            input.taskId && !input.taskId.startsWith('team:')
              ? input.taskId
              : null,
          senderType: SENDER_TYPE.system,
          senderId: null,
          content: { text, parts: [] },
          mentions: null,
          status: MESSAGE_STATUS.sent,
        } as any,
      });
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        {
          message: {
            id,
            channelId,
            senderType: SENDER_TYPE.system,
            senderId: null,
            content: { text, parts: [] },
            mentions: [],
            status: MESSAGE_STATUS.sent,
            createdAt: new Date().toISOString(),
          },
        },
        { type: 'channel', id: channelId },
      );
    } catch (err) {
      this.logger.warn(
        `[ingress] 自动放行留痕失败（忽略）requestId=${input.requestId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // ---- 幂等 ----

  /**
   * 标记并判断是否已见：未见过 → 入 Map + 窗口淘汰最旧；已见 → true。
   *
   * 键由 `dedupKeyOf` 唯一构造（上游身份优先，无上游身份回落到 `workerId:eventId`）。
   */
  private isDuplicate(key: string): boolean {
    if (this.seen.has(key)) {
      return true;
    }
    this.seen.set(key, true);
    this.order.push(key);
    if (this.order.length > DEDUP_WINDOW) {
      const oldest = this.order.shift();
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    return false;
  }

  // ---- 工具 ----

  /** payload status → SESSION_STATUS 合法值；非法/缺失 → null（不更新 DB，emit 透传原值）。 */
  private mapSessionStatus(status: unknown): string | null {
    if (typeof status !== 'string' || !SESSION_STATUS_ALLOWED.has(status)) {
      return null;
    }
    return status;
  }

  /** payload.taskId 合法 → task scope（SSE 订阅过滤）；否则 global。 */
  private scopeOf(taskId: unknown): RealtimeScope {
    if (typeof taskId === 'string' && taskId) {
      return { type: 'task', id: taskId };
    }
    return { type: 'global' };
  }

  /** 任务归属团队的托管开关（Todo9 团队化：读 team.managedMode；无归属 → false）。 */
  private async teamManagedModeOfTask(
    taskId: string,
    requesterMemberId?: string | null,
  ): Promise<boolean> {
    try {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      const teamId = (task as { teamId?: string | null } | null)?.teamId;
      if (!teamId) return false;
      return await this.teamManagedModeById(teamId, requesterMemberId);
    } catch {
      return false;
    }
  }

  /** 团队直接维度的托管开关（团队会话 payload.taskId 为空，经 session.teamId 走此路）。 */
  private async teamManagedModeById(
    teamId: string,
    requesterMemberId?: string | null,
  ): Promise<boolean> {
    return this.managedModeForRequester(teamId, requesterMemberId);
  }

  /**
   * 托管标记的**唯一**判据（QuestionsService.toDtos 与本体 ingestion 必须同口径）。
   *
   * 请求方是团队主 Agent 本人 → 恒 false：主 Agent 无法自确认（confirmByAgent 返回
   * QUESTION_SELF_CONFIRMATION_FORBIDDEN），且调度器的自环分支在企业微信渠道缺失时
   * 不发任何卡片 ⇒ 若仍标记托管，前端会把唯一的弹窗渠道过滤掉，serve 侧权限请求
   * 永久 pending（线上 aq_0000000488/0489/0490 实测挂死 44min / 37min）。
   * 主 Agent 无请求方身份（membership 不可解析）→ 保持团队原值（不静默放宽）。
   */
  private async managedModeForRequester(
    teamId: string,
    requesterMemberId?: string | null,
  ): Promise<boolean> {
    try {
      const team = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { managedMode: true, mainAgentMemberId: true },
      });
      const row = team as {
        managedMode?: boolean | null;
        mainAgentMemberId?: string | null;
      } | null;
      if (!row) return false;
      const isMainAgentOwn =
        !!row.mainAgentMemberId &&
        !!requesterMemberId &&
        requesterMemberId === row.mainAgentMemberId;
      return isMainAgentOwn ? false : (row.managedMode ?? false);
    } catch {
      return false;
    }
  }

  private str(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
  }

  /** 消息 DTO（对齐 worker-dispatcher.toMessageDto）：content/mentions 透传 Json。 */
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

  /**
   * F2 M2：校验 workerId 已注册并返回其空间归属；未注册事件在 handleEvent 入口被 404 拒绝。
   * 老数据 workspaceId 缺失时回落默认空间（迁移已回填，此处仅防御）。
   */
  private async workerWorkspaceOf(workerId: string): Promise<string | null> {
    const row = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: { id: true, workspaceId: true },
    });
    if (!row) return null;
    return row.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT;
  }

  /** F2 MINOR：opencode 会话 id（ses_ 前缀）经 Session.instanceRef 反查平台会话（含当前 workerId）。 */
  private async resolveSessionIdByInstanceRef(
    instanceRef: string,
  ): Promise<{ id: string; workerId: string | null } | undefined> {
    const session = await this.prisma.session.findFirst({
      where: { instanceRef },
      select: { id: true, workerId: true },
    });
    return session ?? undefined;
  }

  /**
   * T9：判断 (平台会话, ses_) 是否属于「已 bound 迁移的旧实例晚到事件」。
   *
   * 仅当事件来自与 Session.workerId 不同的 worker 时才调用（见 resolvePlatformSessionId），
   * 迁移完成后 old worker 的迟到事件不得再改动已迁走会话。事件到达时间 > 迁移完成时间
   * （finishedAt，缺失回落 createdAt）才判 stale；迁移前在途事件保持原处理。
   */
  private async isStaleMigratedInstance(
    sessionId: string,
    oldInstanceRef: string,
  ): Promise<boolean> {
    const row = await this.prisma.sessionMigration.findFirst({
      where: { sessionId, oldInstanceRef, status: 'bound' },
      orderBy: { createdAt: 'desc' },
      select: { finishedAt: true, createdAt: true },
    });
    if (!row) {
      return false;
    }
    const completedAt = row.finishedAt ?? row.createdAt;
    if (!completedAt) {
      return false;
    }
    const completedMs = new Date(completedAt).getTime();
    if (!Number.isFinite(completedMs)) {
      return false;
    }
    return Date.now() > completedMs;
  }

  /**
   * wave1 对齐：把 worker 回流事件的 sessionId 归一为平台 Session 主键——已 s_ 前缀
   * 直接透传（无反查开销）；ses_ 前缀（opencode 会话 id，worker 执行端点透传 dispatch
   * 下发的 sessionId）经 instanceRef 反查映射；其他/缺失 → undefined（调用方兜底）。
   *
   * F3 缺陷②回写副作用：ses_ 前缀反查**未命中**——worker 端 404 重建了新 opencode 会话
   * （45e0fdf，instanceRef 仍指向旧值）→ 将该 worker 正在运行的**唯一** Session 的
   * instanceRef 回写为新会话 id（幂等），返回该 Session 平台主键。否则 worker 上送
   * session.updated(idle) 时反查失败 → idle 无法落库 → session 永久卡 running。
   *
   * team-only（Todo 5）：任务锚定精确回写分支已删——未知
   * instanceRef（含多 running 无法唯一、worker 缺失）→ undefined，调用方保留原始
   * ses_ id 继续（reply 直传 worker 调 serve；落库走 payload 兜底），不误写他会话。
   */
  private async resolvePlatformSessionId(
    sessionId: string | undefined,
    workerId?: string,
    taskId?: string,
    agentId?: string,
  ): Promise<string | undefined | null> {
    if (!sessionId) {
      return undefined;
    }
    if (sessionId.startsWith('s_')) {
      return sessionId;
    }
    const resolved = await this.resolveSessionIdByInstanceRef(sessionId);
    if (resolved) {
      // T9：只有「非当前 worker」的事件才需要查 session_migrations（绝大多数事件来自当前
      // worker，无额外查询）；命中已 bound 迁移且晚于迁移完成 → stale，返回 null 供各 handler
      // 丢弃（区别于 undefined「解析不到，走兜底」）。
      if (
        workerId &&
        resolved.workerId &&
        resolved.workerId !== workerId &&
        (await this.isStaleMigratedInstance(resolved.id, sessionId))
      ) {
        this.logger.debug(
          `[ingress] session_migration_stale_event_dropped session=${resolved.id} workerId=${workerId} sessionWorkerId=${resolved.workerId} oldInstanceRef=${sessionId}`,
        );
        return null;
      }
      return resolved.id;
    }
    if (!workerId) {
      return undefined;
    }
    const adopted = await this.adoptNewInstanceRef(sessionId, workerId);
    if (adopted === null) {
      // T9：未知 ses_ 属于已 bound 迁移的旧实例 → 拒绝采纳且丢弃事件，避免劫持新会话。
      return null;
    }
    if (adopted) {
      return adopted;
    }
    return undefined;
  }

  /**
   * F3 缺陷②回写：worker 端 404 重建的新 opencode 会话 id（ses_ 前缀且 instanceRef 反查
   * 未命中）→ 将该 worker 正在运行的**唯一** Session 的 instanceRef 更新为新会话 id。
   * 唯一命中 → 返回平台主键（s_ 前缀）并回写；不唯一/未命中 → undefined（不误写）。
   * 幂等：instanceRef 已是新值（此前已回写）→ 不重复 updateMany。
   */
  private async adoptNewInstanceRef(
    newRef: string,
    workerId: string,
  ): Promise<string | undefined | null> {
    // T9：未知 ses_ 若是某条已 bound 迁移的 oldInstanceRef（且迁移已完成），它属于
    // 迁走的旧实例，绝不能采纳回写到新会话（否则旧实例的会话被劫持）。null = 明确拒绝；
    // undefined = 现有「不唯一/无法定位」语义（调用方走兜底）。
    const staleMigration = await this.prisma.sessionMigration.findFirst({
      where: { oldInstanceRef: newRef, status: 'bound' },
      orderBy: { createdAt: 'desc' },
      select: { finishedAt: true, createdAt: true },
    });
    if (staleMigration) {
      const migratedAt = staleMigration.finishedAt ?? staleMigration.createdAt;
      const migratedMs = migratedAt ? new Date(migratedAt).getTime() : NaN;
      if (Number.isFinite(migratedMs) && migratedMs < Date.now()) {
        this.logger.warn(
          `[ingress] session_migration_stale_adopt_refused newRef=${newRef} workerId=${workerId}`,
        );
        return null;
      }
    }
    const running = await this.prisma.session.findMany({
      where: { workerId, status: SESSION_STATUS.running },
      select: { id: true, instanceRef: true },
    });
    if (running.length !== 1) {
      // 同 worker 多会话并发或无 running 会话 → 无法可靠定位，放弃回写（现状行为）
      return undefined;
    }
    const session = running[0];
    if (session.instanceRef !== newRef) {
      try {
        await this.prisma.session.updateMany({
          where: {
            id: session.id,
            status: SESSION_STATUS.running,
            instanceRef: { not: newRef },
          },
          data: { instanceRef: newRef },
        });
        this.logger.log(
          `[ingress] 回写 session ${session.id} instanceRef → ${newRef}（worker 404 重建新会话，workerId=${workerId}）`,
        );
      } catch (err) {
        this.logger.warn(
          `[ingress] session ${session.id} instanceRef 回写失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return session.id;
  }

  /** 通知全部注册回调（对齐 MessageDispatcher.notify：异常被吞，订阅者失败不影响主流程）。 */
  private notify<T>(callbacks: ((payload: T) => void)[], payload: T): void {
    for (const cb of callbacks) {
      try {
        cb(payload);
      } catch {
        // 订阅者（如 T10 落库）失败不阻断事件处理
      }
    }
  }
}
