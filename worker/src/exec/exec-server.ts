/**
 * T10 执行端点（方案 A：worker 主动推）。
 *
 * 独立 HTTP server（node:http 内置，不引依赖），固定端口 WORKER_EXEC_PORT（默认 4198），
 * 监听两个端点：
 * - `POST /execute`：收到执行请求 → 立即 202 {accepted:true}（fire-and-forget）→
 *   异步驱动 serve（createSession → sendMessage → awaitCompletion）→ 事件经 EventSender
 *   按序上送（session.updated running → message.part.delta 流式 → task.completed/idle
 *   或 agent.status error/failed）。trackInstanceStart/End 驱动心跳 load 计数。
 * - `GET /file?path=<绝对路径>`（FR-41）：控制面经 WorkerClient 从 worker 工作区拉取
 *   文件内容（X-Worker-Token 鉴权，只读文件，10MB 上限），group_post fileRef 归档用。
 *
 * 另有 **会话/模型端点组**（T10 / 决策 D3）：`POST /sessions`、`POST /sessions/:id/prompt`、
 * `POST /sessions/:id/abort`、`GET /sessions/:id/messages`、`GET /models`——控制面此前
 * 直连 opencode 的 5 个调用点全部收进 worker（经 OpenCodeDriver 接缝转发），
 * 控制面从此只认 vteam 自有的 wire 形状。五者均带 X-Worker-Token 鉴权。
 *
 * 并发安全：同一 worker 多任务（多 session）并行执行；每个 /execute 独立驱动，按
 * opencode 会话 id（请求 sessionId 或新建）区分，serve 单实例多会话。
 *
 * 事件 payload 对齐 server 契约（worker-event.ingress.ts TaskCompletedPayload/
 * AgentStatusPayload）：sessionId 语义为 opencode 会话 id（ses_ 前缀），server 侧
 * 经 Session.instanceRef 反查映射平台 Session 主键（F2 MINOR 防御）。
 */

import * as os from 'node:os';
import { sep as pathSep } from 'node:path';
import { toLocalWorkspacePath } from '../runtime/workspace-path-shim';
import { promises as fsp } from 'fs';
import * as http from 'http';
import { timingSafeEqual } from 'node:crypto';
import * as path from 'path';
import { EventSender } from '../client/event-client';
import {
  CompletionResult,
  CompletionTimeoutError,
  type WorkerErrorPolicy,
  MessageDeltaTracker,
  sendAndAwait,
} from '../driver/prompt-await';
import { ServeEventStream } from '../driver/serve-event-stream';
import {
  hasEventChannel,
  type EngineEvent,
  type EngineEventSubscription,
  type EngineStreamStatus,
} from '../driver/engine-events';
import {
  RunTerminalGate,
  V2RunEventScope,
  V2StreamAccumulator,
  assembleAssistantText,
  deriveUpstreamIdentity,
  mapV2Event,
  normalizeV2ContentIdList,
  normalizeV2ContentIds,
  resolveV2SessionId,
} from '../driver/v2-event-map';
import type { V2EventFrame } from '../driver/v2-event-map';
import { BackgroundShellTracker } from './background-shell-tracker';
import { isServeFatalLine } from '../runtime/serve-log';
import { ResourceInjector } from '../resources/injector';
import {
  LOCAL_CONFIG_KINDS,
  LocalConfigApplier,
  LocalConfigError,
  LocalConfigKind,
} from './local-config';
import { ConfigReloadOutcome } from '../reload/config-reloader';
import { PluginSynchronizer } from '../plugins/plugin-sync';
import { PLUGIN_FILE_SIZE_LIMIT } from '../plugins/plugin-types';
import {
  LocalPluginRegistrar,
  LocalPluginRegistrationError,
  LocalPluginSyncError,
} from '../plugins/local-plugin-registration';
import {
  PendingRequestSnapshot,
  detectPendingRequests,
  fetchPendingForms,
  fetchPendingPermissions,
} from '../reload/pending-requests';
import {
  DriverModelRef,
  DriverRequestError,
  DriverSessionInfo,
  Logger,
  DriverMessage,
  DriverContent,
  OpenCodeDriver,
} from '../driver/opencode-driver';
import {
  ensureBrowserProfileDir,
  resolveBrowserScopeId,
} from '../browser/browser-tools';
import {
  touchInstanceActivity,
  trackInstanceEnd,
  trackInstanceRekey,
  trackInstanceStart,
} from '../instance-tracker';
import { UNKNOWN_MODEL_KEY, WORKER_EVENT_TYPES } from '../protocol/worker-protocol';
import type { UpstreamEventIdentity, WorkerAuditPayload, WorkerEventType } from '../protocol/worker-protocol';
import type {
  CreateSessionRequestPayload,
  SecretCommandRequestPayload,
  SecretCommandResponsePayload,
  SensitiveCommandOutput,
  SessionAbortResponsePayload,
  SessionCompactResponsePayload,
  SessionImportRequest,
  SessionImportResponse,
  SessionMessagesQuery,
  SessionMessagesResponsePayload,
  SessionPromptRequestPayload,
  SessionPromptResponsePayload,
  SessionTransferData,
  WorkerIntegrationInfo,
  WorkerModelInfo,
  WorkerModelRef,
} from '../protocol/worker-protocol';
import { collectFileArtifacts } from './artifact-extract';
import { capMessageParts } from './message-part-cap';
import { SensitiveCommandError, runSensitiveCommand } from './sensitive-command';
import type { SensitiveCommandErrorCode } from './sensitive-command';

export interface ExecutionConfig {
  permissions: Record<string, 'allow' | 'ask' | 'deny'>;
  writePaths: string[];
}

/** POST /execute 请求体（server dispatchForTarget 下发形状）。 */
export interface ExecuteRequestPayload {
  /** 平台 Task 主键（t_ 前缀），事件回流透传。 */
  taskId?: string;
  /** Agent id（a_ 前缀），事件回流透传。 */
  agentId?: string;
  /** 消息来源频道 id，事件回流透传（server 据此群聊优先回结论）。 */
  channelId?: string;
  /** opencode 会话 id（ses_ 前缀，复用 serve 会话）；缺省则 createSession 新建。 */
  sessionId?: string;
  /** 提示内容：字符串（转单 text part）或 parts 数组（透传 serve）。 */
  prompt: string | unknown[];
  /** 模型选择（可选，缺省 serve 默认模型）。 */
  model?: DriverModelRef | null;
  /** opencode agent 名（可选，缺省 serve 默认 agent）。 */
  agent?: string;
  /** 工作目录（prompt_async query 参数）。 */
  directory?: string;
  /**
   * 用户消息图片附件引用（问题二：图片进执行上下文）。worker 下载到执行目录后以
   * serve file part 形式并入 prompt。url 仅接受 /uploads/… 相对路径（按
   * serverBaseUrl 拼接）或与 serverBaseUrl 同源的 http(s) 绝对 URL；file://
   * 等本地路径一律拒绝（server 不得指定 worker 本地路径，防路径穿越）。
   */
  attachments?: ExecuteAttachment[];
  /** P7：顶层 system 提示（产出物协议/@机制等，serve 拼入 LLM system message，不进会话记录）。 */
  system?: string;
  /** 执行策略配置（服务端 ExecutionPolicy 下发，worker 盲翻成 opencode 配置，A1 通道①）。 */
  executionConfig?: ExecutionConfig;
  /** 在飞注入标志（双写镜像 server 语义：同 ses 已有运行，仅追加 prompt，不建跟踪/不出终态事件）。 */
  inFlight?: boolean;
  /**
   * 会话上下文压缩策略（服务端平台配置下发）。
   *
   * 命中条件（worker 判定）：不活跃 ≥ idleDays 且当前上下文 ≥ minContextTokens。
   * 命中时**先压缩、等落完、才投递本条消息**；`awaitMs` 是等待上限，超时
   * 放弃压缩、照常投递（fail-open）。字段缺失 = 不压缩（旧 server 行为不变）。
   */
  compactIfStale?: {
    idleDays: number;
    minContextTokens: number;
    awaitMs: number;
    timeoutMs: number;
  };
}

/**
 * POST /question-reply 请求体（server QuestionsService 下行调 worker 执行端点）。
 * 两种语义按字段区分：
 * - question：{sessionId, requestId, answers: string[][]}——回答；answers=null + reject=true → rejectQuestion
 * - permission：{sessionId, permissionId, response: "once"|"always"|"reject"}——权限确认
 * sessionId 为 opencode 会话 id（ses_ 前缀，server 从平台 Session.instanceRef 反查）。
 */
export interface QuestionReplyRequestPayload {
  sessionId: string;
  requestId?: string;
  answers?: string[][] | null;
  reject?: boolean;
  permissionId?: string;
  response?: 'once' | 'always' | 'reject';
}

/**
 * POST /execute 的单个附件引用（轻量引用，不含字节；worker 按需下载落盘）。
 * 图片（mime=image/*）落盘后进模型视觉上下文；其余类型落盘到工作目录
 * `attachments/` 并在 prompt 里给出本地路径/大小/建议，由模型自行解压/解析。
 */
export interface ExecuteAttachment {
  /** /uploads/… 相对路径或 http(s) 绝对 URL（file:// 等本地路径拒绝）。 */
  url: string;
  /** MIME（图片如 image/png；缺省按扩展名推断；非图片按 application/octet-stream）。 */
  mime?: string;
  /** 原文件名（缺省取 url basename，用于落盘命名与 prompt 指引）。 */
  filename?: string;
}

/**
 * FR-41：GET /file 单文件大小上限（20MB，超限 413）。
 * 这是「控制面从 worker 拉取产出物文件」的独立预算。2026-11-30 从 10MB 提到 20MB：
 * server uploads 放行到 20MB、worker 入站附件 20MB、企微 SDK 分片上传约 50MB，
 * 唯独本端点是 10MB，成为整条链路最窄的口子——实测 11.5MB 的 Word（含 187 张截图）
 * 在 wecom_reply 发文件前就被这里 413 拦下，根本没走到企微。
 * 与 MAX_ATTACHMENT_BYTES（消息附件下载，同为 20MB）口径对齐。
 */
export const MAX_FILE_FETCH_BYTES = 20 * 1024 * 1024;

/**
 * 计划文档目录（按顺序探测，先命中者胜）。
 *
 * `.opencode/plans/` 是 opencode 原生 plan agent 的约定位置（也是 vteam 早期约定）；
 * `.vteam/plans/` 是 V1 引擎接缝后的新布局（见 engine/workspace-layout.ts）。
 *
 * 读取时**两个目录都扫**（合并结果，按文件名去重），因此不论 agent 用哪个位置都能展示；
 * 写入（用户上传）统一落 `PLAN_DOCS_DIR`（首个位置）——**保持既有落点不变**，
 * 避免历史工作目录里已上传的计划文件失联。
 */
export const PLAN_DOCS_DIRS = ['.opencode/plans', '.vteam/plans'] as const;
/** 计划文档写入位置（上传落点）：取探测列表首位。 */
export const PLAN_DOCS_DIR = PLAN_DOCS_DIRS[0];
/** 计划文档读取上限（单文件 256KB，超限截断 + truncated 标记，防大文件撑爆列表响应）。 */
export const MAX_PLAN_DOC_BYTES = 256 * 1024;
/** 计划文档上传上限（1MB，与 maxBodyBytes 默认对齐；超限 413）。 */
export const MAX_PLAN_UPLOAD_BYTES = 1024 * 1024;

/** POST /sessions/import 请求体上限（64MB；会话迁移大会话整包导入，独立于 maxBodyBytes）。 */
export const MAX_SESSION_IMPORT_BODY_BYTES = 64 * 1024 * 1024;
/**
 * 计划文件名白名单（路径穿越唯一防线）：字母数字开头，仅含字母数字/`_`.`-`，
 * 必须 `.md` 结尾。`basename` 之后仍校验——`a/../b.md` 之类全部拒绝。
 */
export const PLAN_DOC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.\-]*\.md$/;

/**
 * 单个附件（图片 / 文档 / 压缩包等）下载上限（20MB，与 server uploads 侧
 * `FILE_SIZE_LIMIT` 对齐——控制面放行的文件都能送达执行上下文）。
 * 超限不落盘，改在 prompt 内注明（模型如实告知用户重发/压缩，不静默谎称看见）。
 * 与 MAX_FILE_FETCH_BYTES（GET /file 控制面拉取，20MB）解耦，互不影响。
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/**
 * 图片扩展名 → MIME（与 server 下发口径一致：png/jpg/jpeg/gif/webp）。
 * 仅这些类型进模型视觉链路；其余扩展名按文件落盘交模型自行解析。
 */
const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/**
 * 待答复项检测的**会话范围上限**（FIFO 淘汰最旧的）。
 *
 * 为什么要界：检测是**逐会话**的（`GET /api/session/{id}/form` 与 `/permission`），
 * 成本 = 2×会话数的本地 HTTP 往返；会话数无界会让一次配置变更越等越久。
 * 取 100：待答复项属于「用户正在交互」的会话（必然是近期的），
 * 100 个会话的检测成本 ≈ 200 次本地往返（亚秒级）。
 */
export const KNOWN_SESSIONS_LIMIT = 100;

/**
 * T14：**终态宽限期** ms（事件路 ↔ 轮询路合流时的等待上限）。
 *
 * 轮询路判定完成（见到 step-finish）后，若事件路还没给出终态，等这么久让它补齐——
 * 目的是让「轮询先到」与「事件先到」两种顺序**得到同一个结论**（事件证据优先）。
 * 与 `prompt-await` 的默认值同口径（500ms）。
 */
const EVENT_GRACE_MS = 500;

export interface ExecServerOptions {
  /** 监听端口（WORKER_EXEC_PORT）。 */
  port: number;
  /** 驱动 serve 的 OpenCodeDriver。 */
  driver: OpenCodeDriver;
  /** 事件上送通道（进程内 EventSender 单例）。 */
  sender: EventSender;
  /**
   * FR-41：文件端点鉴权 token（X-Worker-Token === workerToken 才允许 GET /file）。
   * 空 = 拒绝所有文件请求（文件读取更敏感，无 token 配置时宁可不暴露，绝不无鉴权放行）。
   */
  workerToken?: string;
  /**
   * 首字超时阈值 ms（audit 模式仅记录审计日志，不 abort；abort 模式保留旧行为）。
   * 缺省 0=禁用首字阈值（env WORKER_FIRST_TOKEN_TIMEOUT_MS 可 opt-in）。
   * 首字出现后无完成超时。
   */
  firstTokenTimeoutMs?: number;
  /**
   * 模型错误处理策略（env WORKER_ERROR_POLICY，默认 audit）：audit=只记审计日志不中止；
   * abort=旧的超时/关键词提前 abort 行为（兼容/测试）。
   */
  errorPolicy?: WorkerErrorPolicy;
  /** 审计事件回调（index.ts 接入 EventSender → audit.log 事件上送 server）。 */
  onAudit?: (event: WorkerAuditPayload) => void;
  /**
   * 执行总时长阈值 ms（透传 awaitCompletion；opt-in，默认 0 = 禁用）。audit 模式只记录
   * 审计日志；abort 模式到期限仍无完成（step-finish）→ abort + 抛「执行总时长超限」。
   * env WORKER_TOTAL_TIMEOUT_MS 可配。
   */
  totalTimeoutMs?: number;
  /** 完成判定轮询间隔 ms（透传 awaitCompletion；缺省其默认 500）。 */
  pollMs?: number;
  /**
   * T17：serve 最近模型错误日志行读取器（数据源 OpencodeServer.recentErrors()，index.ts
   * 接线注入）。awaitCompletion 每轮轮询调用（参数 = 会话 id，剔除其它会话历史错误），
   * serve 对 Rate limit/Free usage 等 APIError 不透传 message.info.error——匹配关键词时
   * 提前 abort + 抛错（错误文本透传前端），不再空等首字超时。缺省 = 不检测（保持原行为）。
   */
  serveErrorReader?: (sessionID: string) => string[];
  /**
   * 原始 serve 日志尾部读取器（数据源 OpencodeServer.recentLogTail()）。模型错误不可提取时
   * 把原始行附进失败原因，保证失败始终携带证据。缺省 = 不附证据（保持原行为）。
   */
  serveLogReader?: (sessionID: string) => string[];
  /** 请求体大小上限 bytes；默认 1MB。 */
  maxBodyBytes?: number;
  /** POST /sessions/import 请求体大小上限 bytes；默认 64MB（MAX_SESSION_IMPORT_BODY_BYTES）。 */
  maxSessionImportBytes?: number;
  /**
   * 控制面基址（config.serverUrl，如 http://server:3000）：附件相对路径
   * （/uploads/…）按此拼接下载。缺省则只接受绝对 URL 的附件。
   */
  serverBaseUrl?: string;
  /** 日志输出；默认 console。 */
  logger?: Logger;
  /**
   * Browser profile root（worker workDir，如 /data/vteam-worker）：runExecution
   * 按 opencode 会话 id 预建 browser-profiles/<scope>/（per-agent 隔离落点，
   * 见 browser-tools.ts）。缺省 = 不预建（shim 运行时仍会自建；单测默认关闭，
   * 避免触碰真实文件系统）。
   */
  browserProfileRoot?: string;
  /**
   * opencode serve 工作目录（worker workDir，如 /data/vteam-worker）。
   * GET /agents 未显式传 directory 时的回落值——必须与 serve 的 cwd 一致，
   * 否则列出的 agent 集合与实际执行时不符（serve 按 directory 发现 opencode.json）。
   * 缺省 = 不回落（返回 400 要求调用方显式传 directory）。
   */
  workDir?: string;
  /**
   * git 凭证文件的**插件可见 HOME**（= opencode 隔离配置域的 HOME；index.ts 注入）。
   *
   * 为什么需要：git 工具族是 opencode 插件，跑在 serve 子进程里，而隔离配置域把子进程的
   * HOME 重定向到隔离域 ⇒ 凭证必须落到那里，插件才读得到。
   * 缺省 = 不传（只写 worker 自己 HOME；仅老调用方/单测会走到）。
   */
  gitCredsHome?: string;
  /**
   * OmO 配置保存后重启 serve 使新配置生效（index.ts 注入 RestartCoordinator.requestRestart）。
   *
   * 为什么必须重启：opencode 在 serve **启动时**读取 OmO 配置，改文件不热生效——不重启则
   * 新会话仍用旧模型（实测确认）。这里复用 RestartCoordinator 而非直接 restart，因为后者
   * 会先判断有无活跃会话：无 → 立即重启；有 → 挂起等归零，**不会中断进行中的会话**。
   *
   * 返回值透传给前端：'executed'（已重启，下个会话即生效）/ 'pending'（有活跃会话，
   * 已挂起等归零）。缺省不注入 = 保存后不重启（配置留待下次自然重启生效）。
   */
  restartServe?: (reason: string) => Promise<'executed' | 'pending'>;
  /**
   * 配置热重载执行器（**不重启 serve 进程**；index.ts 注入 ConfigReloader.reload）。
   *
   * 与 `restartServe` 的分工：
   * - `restartServe` = **真重启**（二进制升级 / 运维重启 / 崩溃恢复）；
   * - `reloadServe`  = **热重载**（配置类变更：skills/tools/MCP/agent 策略/模型凭据）。
   *
   * 返回值：热重载结局（'reloaded' 已生效 / 'deferred' 有待答复项故延后，改走文件监听
   * 路径 / 'failed' 调用失败 / 'unverified' 重载成功但效果未确认 ⇒ 调用方回退真重启）。
   * 缺省不注入 = /config/reload 返回 503（与 /config/restart 同款契约）。
   */
  reloadServe?: (reason: string) => Promise<ConfigReloadOutcome>;
  /**
   * 独立模式（WORKER_STANDALONE）：挂载 POST /config/* 本地配置下推端点。
   * 缺省 false = 不挂载（注册模式的配置一律走控制面下发，避免双事实源）。
   */
  standalone?: boolean;
  /**
   * 资源注入器（独立模式本地配置下推用）。standalone=true 时必须提供，
   * 否则 /config/* 返回 503。
   */
  resourceInjector?: ResourceInjector;
  /**
   * 独立模式插件直接注册（POST/GET /config/plugins）用的同步器。
   * 仅 opencode 引擎会构造；未注入时端点返回 503（dsh/缺失等价）。
   */
  pluginSync?: PluginSynchronizer | null;
  /** 插件期望集合的 workerId（校验用；与插件同步器同源）。 */
  workerId?: string;
  /**
   * Prometheus 抓取端点配置：在既有执行端点端口上挂 GET /metrics。
   * token 为空或 enabled=false 时端点 404（fail-closed）。
   */
  metrics?: {
    enabled?: boolean;
    token?: string;
    render: () => string;
  };
  /** 运行态指标埋点回调（二期：会话创建/首字/轮次耗时与结局）。 */
  runtimeMetrics?: ExecServerRuntimeMetricsObserver;
}

export interface ExecServerRuntimeMetricsObserver {
  onSessionCreated?: () => void;
  onFirstToken?: (durationMs: number) => void;
  onTurnFinished?: (
    outcome: 'ok' | 'error' | 'timeout' | 'cancelled',
    durationMs: number,
  ) => void;
}

/** 轮次失败原因归类（仅用于指标 outcome 有界标签）。 */
export function classifyWorkerTurnOutcome(
  err: unknown,
  message: string,
): 'timeout' | 'cancelled' | 'error' {
  if (err instanceof CompletionTimeoutError) return 'timeout';
  if (/abort|cancel|中止|取消/i.test(message)) return 'cancelled';
  if (/timeout|超时|无响应/i.test(message)) return 'timeout';
  return 'error';
}

/** 请求体解析失败（非 JSON / 缺字段）。 */
export class ExecuteRequestError extends Error {}

/** model 可读描述（providerID/modelID；缺省 → 标记 serve 默认模型，供日志排障确认实际模型）。 */
function describeModel(model: DriverModelRef | null | undefined): string {
  if (!model) {
    return '(default)';
  }
  return `${model.providerID}/${model.modelID}`;
}

/** 用量口径模型标识（`providerID/modelID` 原样组合；缺失/空 → UNKNOWN_MODEL_KEY 哨兵串）。 */
function usageModelKey(model: DriverModelRef | null | undefined): string {
  if (!model?.providerID || !model.modelID) {
    return UNKNOWN_MODEL_KEY;
  }
  return `${model.providerID}/${model.modelID}`;
}

/**
 * task.completed 的 model 取值链（**唯一**出口，格式统一走 usageModelKey，禁止旁路拼接）：
 *
 * 1. `configured`（payload.model = 显式下发的模型，来源 agent/worker 的 default_model_id）
 *    —— 配置即事实，优先级最高；显式配置了但 serve 回报不同模型时以配置为准（防 serve
 *    会话中途被换模型的统计漂移）。
 * 2. `reported`（serve 回报的实际模型 = CompletionResult.model，来自 assistant 消息
 *    info.providerID/modelID）—— 零配置环境（default_model_id 为空 → 下发 body 不带
 *    model）的唯一真相来源：serve 用自己的默认模型，不回报就永远落 unknown。
 * 3. 两级都缺 → UNKNOWN_MODEL_KEY 哨兵串（下游无需判空）。
 */
export function resolveUsageModelKey(
  configured: DriverModelRef | null | undefined,
  reported: DriverModelRef | null | undefined,
): string {
  const fromConfig = usageModelKey(configured);
  return fromConfig !== UNKNOWN_MODEL_KEY ? fromConfig : usageModelKey(reported);
}

/** 将字符串 prompt 归一为 parts 数组（对象数组直接透传）。 */
export function normalizeParts(prompt: string | unknown[]): unknown[] {
  if (typeof prompt === 'string') {
    return [{ type: 'text', text: prompt }];
  }
  return prompt;
}

/**
 * 会话类端点的路径段解析（`/sessions/:id/<action>`）。
 *
 * 为什么需要它：本文件的路由分发是「pathname 精确串比较」，而会话类端点带一个
 * **路径参数**（会话 id）。段数必须**精确**匹配——`/sessions/abc`（少一段）与
 * `/sessions/abc/prompt/extra`（多一段）都**不算命中**，杜绝错路由静默命中
 * （例如把 `/sessions/abc` 当成 `/sessions/:id/messages` 去拉消息）。
 *
 * - 两段都做 URL 解码（会话 id 可能含需转义的字符，如 `%2F`）。
 * - 解码失败（非法转义序列）或段为空 → 视为不匹配（上层回 404）。
 */
export function parseSessionActionPath(
  pathname: string,
): { id: string; action: string } | null {
  const segments = pathname.split('/');
  // 前导 '/' 会切出一个空串 → 合法形态是 ['', 'sessions', ':id', '<action>']（长度 4）
  if (segments.length !== 4) {
    return null;
  }
  if (segments[0] !== '' || segments[1] !== 'sessions') {
    return null;
  }
  const id = decodePathSegment(segments[2]);
  const action = decodePathSegment(segments[3]);
  if (!id || !action) {
    return null;
  }
  return { id, action };
}

/**
 * 会话资源路径解析（`/sessions/:id`，仅两段），用于 DELETE /sessions/:id。
 * 段数必须精确匹配；段做 URL 解码，非法转义返回 null。
 */
export function parseSessionIdPath(pathname: string): string | null {
  const segments = pathname.split('/');
  if (segments.length !== 3) {
    return null;
  }
  if (segments[0] !== '' || segments[1] !== 'sessions') {
    return null;
  }
  return decodePathSegment(segments[2]);
}

/** 单个路径段的 URL 解码；空段或非法转义序列 → null。 */
function decodePathSegment(segment: string): string | null {
  if (!segment) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(segment);
    return decoded === '' ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * 解析请求体里的模型引用。
 *
 * 返回 `undefined` = 字段缺席；`null` = 显式 null；对象 = 合法引用。
 * 形状非法时返回 `invalid`（调用方回 400，不静默丢弃调用方的意图）。
 */
function parseModelRef(value: unknown): WorkerModelRef | null | undefined | 'invalid' {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return 'invalid';
  }
  const ref = value as { providerID?: unknown; modelID?: unknown };
  if (typeof ref.providerID !== 'string' || typeof ref.modelID !== 'string') {
    return 'invalid';
  }
  if (!ref.providerID || !ref.modelID) {
    return 'invalid';
  }
  return { providerID: ref.providerID, modelID: ref.modelID };
}

/**
 * 读取驱动 abort 回执里的「是否真的打断了一轮」标志。
 *
 * 驱动契约里 `abort` 只保证「**不抛错**」（对未知/已结束会话是幂等空操作），
 * 回执是否带中断细节由各实现自定（v1 无此概念 → 无回执细节）。故这里做**宽松读取**：
 * 带 `interrupted` 就采信，没带就按 false（= 没有打断任何一轮的证据）。
 */
function readInterruptedFlag(result: unknown): boolean {
  if (result && typeof result === 'object' && 'interrupted' in result) {
    return (result as { interrupted?: unknown }).interrupted === true;
  }
  return false;
}

/**
 * 解析消息端点的分页/截断 query（limit / order / cursor / maxPartChars）。
 *
 * 非法参数返回 null（调用方回 400）——不静默丢弃：调用方传了个错的 limit 却拿到
 * 全量结果，会误判「消息只有这么几条」。
 */
function parseMessagesQuery(url: URL): SessionMessagesQuery | null {
  const query: SessionMessagesQuery = {};
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null && rawLimit !== '') {
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0) {
      return null;
    }
    query.limit = limit;
  }
  const rawOrder = url.searchParams.get('order');
  if (rawOrder !== null && rawOrder !== '') {
    if (rawOrder !== 'asc' && rawOrder !== 'desc') {
      return null;
    }
    query.order = rawOrder;
  }
  const rawCursor = url.searchParams.get('cursor');
  if (rawCursor !== null && rawCursor !== '') {
    query.cursor = rawCursor;
  }
  // perf（session-history）：part 截断阈值，让超大 tool/思考载荷在 worker 出口就截断，
  // 不再把 80MB 原始 parts 传回控制面后丢弃。合法值 = 正整数（与 limit 同规格）。
  const rawMaxPartChars = url.searchParams.get('maxPartChars');
  if (rawMaxPartChars !== null && rawMaxPartChars !== '') {
    const maxPartChars = Number(rawMaxPartChars);
    if (!Number.isInteger(maxPartChars) || maxPartChars <= 0) {
      return null;
    }
    query.maxPartChars = maxPartChars;
  }
  return query;
}

/**
 * 请求体超限后丢弃剩余字节（自身也有上限，防止恶意无限流），使本次响应能被对端读完。
 * 与 readBody 的"超限即 reject 但不 destroy"配合：错误码要送得出去。
 */
function drainRequest(req: http.IncomingMessage, maxDrainBytes = 64 * 1024 * 1024): Promise<void> {
  return new Promise((resolve) => {
    let drained = 0;
    let settled = false;
    const done = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', done);
      req.removeListener('error', done);
      resolve();
    };
    const onData = (chunk: Buffer): void => {
      drained += chunk.length;
      if (drained > maxDrainBytes) {
        req.destroy();
        done();
      }
    };
    req.on('data', onData);
    req.on('end', done);
    req.on('error', done);
    if (req.readableEnded) {
      done();
    }
  });
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let exceeded = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        if (!exceeded) {
          exceeded = true;
          // 不 destroy：413 响应仍需送达（否则对端只看到 socket hang up）。
          // 其余字节交给调用方的 drainRequest 丢弃，这里不再累积内存。
          reject(new ExecuteRequestError(`请求体超过 ${maxBytes} bytes 上限`));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: object,
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * `SensitiveCommandError.code` → 固定 400 文案。
 *
 * 按 code 查表而不是透传 `err.message`：即使模块未来在 message 里带了动态片段，
 * 路由也不会把它（或渲染命令/secret）回给调用方或写进日志。
 */
const SECRET_COMMAND_REJECTIONS: Record<SensitiveCommandErrorCode, string> = {
  invalid_input: '请求体必须是对象且包含 commandTemplate 与 secrets',
  invalid_workdir: 'worker 工作目录未配置或无法解析',
  invalid_template: 'commandTemplate 非法或超过大小上限',
  invalid_secrets: 'secrets 必须是字符串值对象',
  invalid_cwd: 'cwd 必须是工作目录内的相对路径',
  invalid_timeout: 'timeoutMs 必须是正有限数',
};

/** `/secret-command` 单次请求的最终回包（错误与成功共用同一暂存形状，供幂等回放）。 */
interface SecretCommandResult {
  status: number;
  body: SecretCommandResponsePayload | { error: string; code?: SensitiveCommandErrorCode };
}

/** 幂等表条目：归属判定字段 + 执行结果（在途时也可被回放方 await）。 */
interface SecretCommandRecord {
  taskId: string;
  sessionId: string;
  settled: boolean;
  result: Promise<SecretCommandResult>;
}

/**
 * 幂等表上限：只淘汰已落定的旧记录（在途记录永不淘汰），防止长生命周期 worker
 * 无界增长。淘汰掉的 requestId 理论上可重新执行，但重复提交的时间窗远小于容量。
 */
const SECRET_COMMAND_CACHE_MAX = 256;

/**
 * 把模块输出收敛为对外响应体：显式挑拣字段（不 spread 原对象），
 * 保证渲染命令/argv/cwd/secrets 无论模块返回什么形状都出不了 worker。
 */
function toSecretCommandResponse(
  requestId: string,
  output: SensitiveCommandOutput,
): SecretCommandResponsePayload {
  const payload: SecretCommandResponsePayload = {
    requestId,
    status: output.status,
    exitCode: output.exitCode,
    durationMs: output.durationMs,
    stdout: output.stdout,
    stderr: output.stderr,
    stdoutTruncated: output.stdoutTruncated,
    stderrTruncated: output.stderrTruncated,
  };
  if (output.error !== undefined) {
    payload.error = output.error;
  }
  return payload;
}

export class ExecServer {
  private readonly port: number;
  private readonly driver: OpenCodeDriver;
  private readonly sender: EventSender;
  private readonly workerToken: string;
  private readonly firstTokenTimeoutMs: number;
  private readonly errorPolicy: WorkerErrorPolicy;
  private readonly onAudit?: (event: WorkerAuditPayload) => void;
  private readonly totalTimeoutMs: number;
  private readonly pollMs: number;
  private readonly serveErrorReader: ((sessionID: string) => string[]) | undefined;
  private readonly serveLogReader: ((sessionID: string) => string[]) | undefined;
  private readonly maxBodyBytes: number;
  /** POST /sessions/import 单独的体积上限（默认 64MB）。 */
  private readonly maxSessionImportBytes: number;
  private readonly serverBaseUrl: string;
  private readonly browserProfileRoot: string;
  /** GET /agents 的 directory 回落值（worker workDir；缺省空串 = 不回落）。 */
  private readonly workDir: string;
  /** OmO 配置保存后的 serve 重启回调（缺省 undefined = 不重启）。 */
  private readonly restartServe?: (reason: string) => Promise<'executed' | 'pending'>;
  /** 配置热重载回调（缺省 undefined = /config/reload 返回 503）。 */
  private readonly reloadServe?: (reason: string) => Promise<ConfigReloadOutcome>;
  /** 独立模式：挂载 POST /config/* 本地配置下推（注册模式不挂载，避免双事实源）。 */
  private readonly standalone: boolean;
  /** 本地配置下推执行器（standalone=true 且注入 resourceInjector 时可用）。 */
  private readonly localConfig?: LocalConfigApplier;
  /** 独立模式插件直接注册执行器（standalone=true 且注入 pluginSync+workerId 时可用）。 */
  private readonly localPlugins?: LocalPluginRegistrar;
  /** Prometheus 抓取端点（GET /metrics）配置；缺省/未配置 token 时端点不暴露（404）。 */
  private readonly metricsApp?: {
    enabled?: boolean;
    token?: string;
    render: () => string;
  };
  private readonly runtimeMetrics?: ExecServerRuntimeMetricsObserver;
  private readonly logger: Logger;
  /** `POST /secret-command` 幂等表：requestId → 归属 + 执行结果（同 requestId 绝不二次执行）。 */
  private readonly secretCommands = new Map<string, SecretCommandRecord>();
  /**
   * 本 worker 接触过的 opencode 会话 id（新建 + 复用）——待答复项检测的会话范围。
   *
   * 为什么必须**逐会话**查：`POST /api/location/reload` 会取消**所有 location** 的
   * pending 项（实测 v2.0.28），而全局端点 `GET /api/form` 是**按 location 作用域**的
   * （会话 move 到任务目录后查不到）⇒ 用全局端点当闸门会漏判 ⇒ 静默销毁用户正在
   * 作答的问题。逐会话查与 location 无关。
   *
   * ⚠️ **有界**：只保留最近 {@link KNOWN_SESSIONS_LIMIT} 个会话（FIFO 淘汰）——
   * 待答复项属于「用户正在交互」的会话（必然是近期的），而逐会话检测的成本是
   * 2×会话数的本地 HTTP 往返，无界会让一次配置变更越等越久。
   */
  private readonly knownSessions = new Set<string>();

  /**
   * **正在执行**的会话集合（sessionId → 开始时间）。
   *
   * 为什么需要：`inFlight` 轻路径是 **fire-and-forget**（不上送事件、不写消息），
   * 它的正确性依赖"另有一个常规执行在收口"这一前提。但 server 侧的在飞登记可能
   * **泄漏**（首字超时后未被清理）⇒ 后续消息被误判为 inFlight ⇒ 直送轻路径 ⇒
   * **永远收不到回复**（实测踩到的黑洞）。
   *
   * 修复：worker 自己维护真值——轻路径执行前确认该会话**确有**常规执行在跑，
   * 否则回退常规执行（保证消息一定有事件与落库）。
   */
  private readonly activeExecutions = new Map<string, number>();
  /** 后台 shell 任务跟踪器（进程级持久事件流，跟踪轮次结束后的后台任务开始/结束）。 */
  private readonly backgroundShells: BackgroundShellTracker;
  private server: http.Server | null = null;

  constructor(options: ExecServerOptions) {
    this.port = options.port;
    this.driver = options.driver;
    this.sender = options.sender;
    this.workerToken = options.workerToken ?? '';
    this.firstTokenTimeoutMs = options.firstTokenTimeoutMs ?? 0;
    this.errorPolicy = options.errorPolicy ?? 'audit';
    this.onAudit = options.onAudit;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 0;
    this.pollMs = options.pollMs ?? 500;
    this.serveErrorReader = options.serveErrorReader;
    this.serveLogReader = options.serveLogReader;
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    this.maxSessionImportBytes =
      options.maxSessionImportBytes ?? MAX_SESSION_IMPORT_BODY_BYTES;
    this.serverBaseUrl = (options.serverBaseUrl ?? '').replace(/\/+$/, '');
    this.browserProfileRoot = options.browserProfileRoot ?? '';
    this.workDir = options.workDir ?? '';
    this.restartServe = options.restartServe;
    this.reloadServe = options.reloadServe;
    this.logger = options.logger ?? console;
    this.backgroundShells = new BackgroundShellTracker({
      sender: this.sender,
      logger: this.logger,
      getStreamConfig: () => {
        const baseUrl = typeof this.driver.baseUrl === 'string' ? this.driver.baseUrl : '';
        if (!baseUrl) return null;
        const serverPassword = this.driver.authPassword || undefined;
        return { baseUrl, serverPassword };
      },
      listActiveShells:
        typeof this.driver.listSessionShells === 'function'
          ? (sessionID) => this.driver.listSessionShells!(sessionID)
          : undefined,
    });
    this.standalone = options.standalone ?? false;
    this.localConfig =
      this.standalone && options.resourceInjector
        ? new LocalConfigApplier({
            injector: options.resourceInjector,
            logger: this.logger,
            gitCredsHome: options.gitCredsHome,
          })
        : undefined;
    this.metricsApp = options.metrics;
    this.runtimeMetrics = options.runtimeMetrics;
    this.localPlugins =
      this.standalone && options.pluginSync && options.workerId
        ? new LocalPluginRegistrar({
            pluginSync: options.pluginSync,
            workerId: options.workerId,
            logger: this.logger,
          })
        : undefined;
  }

  /** 实际监听端口（start 成功后；未启动为 null）。 */
  get boundPort(): number | null {
    return this.server?.address() && typeof this.server.address() === 'object'
      ? (this.server.address() as { port: number }).port
      : null;
  }

  /** 记住一个 opencode 会话（待答复项检测的会话范围；FIFO 有界）。 */
  private rememberSession(sessionID: string): void {
    const id = typeof sessionID === 'string' ? sessionID.trim() : '';
    if (id === '') {
      return;
    }
    this.knownSessions.delete(id);
    this.knownSessions.add(id);
    while (this.knownSessions.size > KNOWN_SESSIONS_LIMIT) {
      const oldest = this.knownSessions.values().next();
      if (oldest.done) {
        break;
      }
      this.knownSessions.delete(oldest.value);
    }
  }

  /**
   * 检测当前是否存在**待答复的表单/权限**（逐会话查；location 无关）。
   *
   * 供配置热重载的安全闸门使用：`POST /api/location/reload` 会取消 pending 项，
   * ⇒ 有 pending 时**不得**重载。检测失败（结论不完整）时返回 `incomplete: true`
   * ⇒ 调用方走保守分支（不重载）。
   */
  async detectPendingRequests(): Promise<PendingRequestSnapshot> {
    return detectPendingRequests(this.driver, this.knownSessions);
  }

  /** 是否已监听。 */
  get isRunning(): boolean {
    return this.server !== null && this.server.listening;
  }

  /** 启动监听。端口占用/绑定失败抛错（调用方决定降级或退出）。 */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err: unknown) => {
          this.logger.error(`[exec] 请求处理异常: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'internal error' });
          }
        });
      });
      server.once('error', (err: Error) => {
        this.server = null;
        reject(err);
      });
      server.listen(this.port, '0.0.0.0', () => {
        this.server = server;
        const address = server.address();
        const bound =
          typeof address === 'object' && address !== null ? address.port : this.port;
        this.logger.info(`[exec] 执行端点就绪: POST http://0.0.0.0:${bound}/execute`);
        if (this.workerToken) {
          this.logger.info(`[exec] 文件端点就绪: GET http://0.0.0.0:${bound}/file?path=<绝对路径>（X-Worker-Token 鉴权）`);
        } else {
          this.logger.warn(`[exec] 文件端点未启用: 未配置 workerToken，GET /file 一律 401`);
        }
        resolve(bound);
      });
    });
  }

  /** 启动后台 shell 持久事件流（serve 就绪后调用；不放任首个 shell 以外的早期事件丢失）。 */
  startBackgroundShellTracking(): void {
    this.backgroundShells.start();
  }

  /** serve 重启后重建后台 shell 持久事件流（baseUrl 可能变化）。 */
  restartBackgroundShellTracking(): void {
    this.backgroundShells.restartStream();
  }

  /** 停止监听（在途执行不中断，事件继续上送）。 */
  stop(): Promise<void> {
    return new Promise((resolve) => {
      const server = this.server;
      this.server = null;
      if (!server || !server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }

  // ---- 请求处理 ----

  /**
   * GET /metrics：Prometheus 文本格式（0.0.4）。
   * 鉴权走 Authorization: Bearer <WORKER_METRICS_TOKEN>（与 X-Worker-Token 分离，
   * 抓取方不需要控制面派发权限）；未配置 token 或显式关闭时返回 404，避免裸奔。
   */
  private handleMetrics(req: http.IncomingMessage, res: http.ServerResponse): void {
    const cfg = this.metricsApp;
    if (!cfg || cfg.enabled === false || !cfg.token) {
      sendJson(res, 404, { error: '未启用指标端点' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: '仅支持 GET' });
      return;
    }
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const expected = `Bearer ${cfg.token}`;
    const a = Buffer.from(auth);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      sendJson(res, 401, { error: '指标端点鉴权失败' });
      return;
    }
    try {
      const body = cfg.render();
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      this.logger.warn(`[exec] /metrics 渲染失败: ${err instanceof Error ? err.message : String(err)}`);
      sendJson(res, 500, { error: '指标渲染失败' });
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/metrics') {
      this.handleMetrics(req, res);
      return;
    }
    if (url.pathname === '/execute') {
      await this.handleExecute(req, res);
      return;
    }
    if (url.pathname === '/file') {
      await this.handleFileFetch(req, res, url);
      return;
    }
    if (url.pathname === '/question-reply') {
      await this.handleQuestionReply(req, res);
      return;
    }
    if (url.pathname === '/secret-command') {
      await this.handleSecretCommand(req, res);
      return;
    }
    if (url.pathname === '/agents') {
      await this.handleAgentsList(req, res, url);
      return;
    }
    if (url.pathname === '/todos') {
      await this.handleTodosList(req, res, url);
      return;
    }
    if (url.pathname === '/plan-files') {
      await this.handlePlanFilesList(req, res, url);
      return;
    }
    if (url.pathname === '/plan-file') {
      await this.handlePlanFileWrite(req, res);
      return;
    }
    // ── 会话/模型端点（T10 / 决策 D3）────────────────────────────────────
    // 这一组是「控制面彻底不直连 opencode」的承载面：控制面此前直连 opencode 的
    // 5 个调用点（建会话/下发提示/读消息/中断/取模型）全部收进 worker，经
    // OpenCodeDriver 接缝转发——控制面从此只认 vteam 自有的 wire 形状。
    if (url.pathname === '/sessions') {
      await this.handleSessionCreate(req, res);
      return;
    }
    if (url.pathname === '/sessions/import') {
      await this.handleSessionImport(req, res);
      return;
    }
    if (req.method === 'DELETE') {
      const deleteSessionId = parseSessionIdPath(url.pathname);
      if (deleteSessionId !== null) {
        await this.handleSessionDelete(req, res, deleteSessionId);
        return;
      }
    }
    const sessionRoute = parseSessionActionPath(url.pathname);
    if (sessionRoute) {
      await this.handleSessionAction(req, res, sessionRoute, url);
      return;
    }
    if (url.pathname === '/models') {
      await this.handleModelsList(req, res);
      return;
    }
    if (url.pathname === '/integrations') {
      await this.handleIntegrationsList(req, res);
      return;
    }
    if (url.pathname.startsWith('/config/')) {
      await this.handleConfigRoute(req, res, url.pathname.slice('/config/'.length));
      return;
    }
    sendJson(res, 404, { error: `未支持的路径: ${url.pathname}` });
  }

  /**
   * /config/<kind>、/config/restart 与 /config/reload（仅独立模式）：本地配置下推。
   * 注册模式返回 404 + 引导（配置一律经控制面下发，避免双事实源）。
   */
  private async handleConfigRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    kind: string,
  ): Promise<void> {
    if (!this.standalone) {
      sendJson(res, 404, {
        error:
          '本地配置下推仅在独立模式可用（WORKER_STANDALONE=true）；注册模式请经控制面下发',
      });
      return;
    }
    if (kind === 'restart') {
      await this.handleConfigRestart(req, res);
      return;
    }
    if (kind === 'reload') {
      await this.handleConfigReload(req, res);
      return;
    }
    if (kind === 'plugins') {
      await this.handleLocalPlugins(req, res);
      return;
    }
    if (!(LOCAL_CONFIG_KINDS as readonly string[]).includes(kind)) {
      sendJson(res, 404, { error: `未知配置类别 /config/${kind}` });
      return;
    }
    await this.handleLocalConfig(req, res, kind as LocalConfigKind);
  }

  private async handleLocalConfig(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    kind: LocalConfigKind,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    if (!this.localConfig) {
      sendJson(res, 503, { error: '本地配置下推未启用（需独立模式 + 资源注入器）' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      await drainRequest(req);
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    try {
      const result = this.localConfig.apply(kind, body);
      sendJson(res, 200, { ...result });
    } catch (err) {
      if (err instanceof LocalConfigError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] /config/${kind} 写入失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * POST /config/plugins：独立模式插件直接注册（声明式替换，立即安装/卸载/热重载）。
   * GET  /config/plugins：读取当前插件状态快照。
   *
   * 文件插件以 base64 随请求带入，不经 server 下载；同步器内部已完成热重载确认，
   * 故不需要调用方再调 /config/reload 或 /config/restart。
   */
  private async handleLocalPlugins(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST' && req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET/POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    if (!this.localPlugins) {
      sendJson(res, 503, {
        error:
          '插件直接注册未启用（需独立模式 + opencode 引擎；dsh 与注册模式不支持）',
      });
      return;
    }
    if (req.method === 'GET') {
      await drainRequest(req);
      sendJson(res, 200, { plugins: this.localPlugins.status() });
      return;
    }
    let raw: string;
    try {
      // base64 文件插件最大 20MB×4/3；放宽本端点请求体上限（其余 /config 仍 1MB）。
      raw = await readBody(
        req,
        Math.max(this.maxBodyBytes, PLUGIN_FILE_SIZE_LIMIT * 2),
      );
    } catch (err) {
      await drainRequest(req);
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    try {
      const result = await this.localPlugins.apply(body);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof LocalPluginRegistrationError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof LocalPluginSyncError) {
        sendJson(res, 502, { error: err.message, sync: err.result });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] /config/plugins 注册失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /** POST /config/restart：触发 serve 重启使已下推配置生效（复用 RestartCoordinator）。 */
  private async handleConfigRestart(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    await drainRequest(req);
    if (!this.restartServe) {
      sendJson(res, 503, { error: '重启回调未注入，无法重启' });
      return;
    }
    try {
      const restart = await this.restartServe('exec /config/restart（本地配置下推）');
      sendJson(res, 200, { restart });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] /config/restart 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * POST /config/reload：触发 serve **热重载**使已下推配置生效（**不重启 serve 进程**）。
   *
   * 与 `/config/restart` 的分工：配置类变更走本端点（无端口漂移、无会话排空、
   * 无 serve 不可用窗口）；`/config/restart` 保留给真正需要换进程的场景。
   *
   * 响应体 `{ reload: 'reloaded' | 'deferred' | 'failed' | 'unverified' }`：
   * - `deferred` = 有待答复的表单/权限，热重载被跳过（改走文件监听路径）；
   * - `failed` / `unverified` = 热重载没成功（调用方可回退到真重启）。
   */
  private async handleConfigReload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    await drainRequest(req);
    if (!this.reloadServe) {
      sendJson(res, 503, { error: '热重载回调未注入，无法热重载' });
      return;
    }
    try {
      const reload = await this.reloadServe('exec /config/reload（本地配置下推）');
      sendJson(res, 200, { reload });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] /config/reload 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /** POST /execute：校验 prompt → 202 {accepted:true} → fire-and-forget 驱动 serve。 */
  private async handleExecute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let payload: ExecuteRequestPayload;
    try {
      payload = JSON.parse(raw || '{}') as ExecuteRequestPayload;
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (payload.prompt === undefined || payload.prompt === null) {
      sendJson(res, 400, { error: '缺少必填字段 prompt' });
      return;
    }
    sendJson(res, 202, { accepted: true });
    // 在飞直送分流（in-flight inject）：注入路径完全位于 runExecution 之外——
    // 不做 trackInstanceStart/End 计数、不出 task.completed / AGENT_STATUS /
    // instance 生命周期事件（归属由原在飞执行统一收口，其完成回调在最后一个
    // step-finish 后出终态，server 端一次注销收口）。
    if (payload.inFlight && payload.sessionId) {
      // ⚠️ **防空转**：确认该会话确有常规执行在跑，否则回退常规执行。
      // 原因：server 的在飞登记可能泄漏（首字超时后未清理，TTL 30 分钟）⇒
      // 后续消息被误标 inFlight ⇒ 直送 fire-and-forget 轻路径 ⇒ 无事件、无落库
      // ⇒ 前端**永远收不到回复**（实测黑洞）。
      const running = this.activeExecutions.has(payload.sessionId);
      if (!running) {
        this.logger.warn(
          `[exec] 收到 inFlight 请求但会话 ${payload.sessionId} 并无在飞执行` +
            '（server 在飞登记可能泄漏）→ 回退常规执行（保证事件与落库）',
        );
      } else {
        void this.runInFlightPrompt(payload);
        return;
      }
    }
    void this.runExecution(payload);
  }

  /**
   * 在飞注入（轻路径）：把新消息以追加 user prompt 直送正在运行的 opencode 会话。
   * opencode 1.x 运行循环每 step 重读消息库，本 user 消息将于下一 step 边界被消化，
   * 完成事件由原在飞执行统一收口——本路径不复用 runExecution：不建 load 跟踪、
   * 不做 baselineIds 快照、不做 completion 轮询/首字等待、不建 delta tracker
   * （流式输出由原执行的 SSE/poll 覆盖）。parts 组装复用常规路径的
   * prepareAttachmentParts（全部附件照常落盘：图片并入 file part、其余落盘+注记）；sendMessage 仅
   * fire-and-forget，失败仅 logger.warn 不重试、不上送事件、绝不上抛（异步任务无捕获方）。
   */
  private async runInFlightPrompt(payload: ExecuteRequestPayload): Promise<void> {
    const sessionId = payload.sessionId ?? '';
    this.rememberSession(sessionId);
    try {
      const { fileParts, notes } = await this.prepareAttachmentParts(payload);
      const parts: unknown[] = [
        ...normalizeParts(payload.prompt),
        ...fileParts,
        ...(notes.length > 0 ? [{ type: 'text', text: notes.join('\n') }] : []),
      ];
      await this.driver.sendMessage(sessionId, {
        model: payload.model ?? null,
        agent: payload.agent,
        parts,
        directory: payload.directory,
        system: payload.system,
        // T18/D7：在飞注入 = **插队**（steer）——打断当前轮、按新指令重跑。
        // 显式给出，不依赖驱动端的默认投递策略（默认值一变行为就静默漂移）。
        delivery: 'steer',
      });
      this.logger.info(`[exec] 在飞注入 -> ${sessionId} parts=${parts.length}`);
    } catch (err) {
      this.logger.warn(
        `[exec] 在飞注入失败 session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * FR-41：GET /file?path=<绝对路径>——控制面经 WorkerClient 从 worker 工作区拉取文件内容。
   * - 鉴权必做：X-Worker-Token === workerToken（缺失/不匹配/未配置 token → 401），
   *   文件读取比 /execute 更敏感（execute 无鉴权契约保持不变，本端点独立把关）。
   * - 只允许读取文件：stat 非文件（目录）→ 400；超过 10MB → 413；读失败 → 404。
   * - 成功 → 200 原始文件内容（application/octet-stream，二进制安全）。
   */
  private async handleFileFetch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] file fetch -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    const filePathRaw = (url.searchParams.get('path') ?? '').trim();
    // Windows 兼容垫片：控制面用 POSIX `/data/vteam-worker/...` 拉文件时映射到本地 WORK_DIR
    const filePath = toLocalWorkspacePath(filePathRaw, this.workDir);
    if (!filePath.trim()) {
      this.logger.warn(`[exec] file fetch -> 缺少 path 参数 (HTTP 400)`);
      sendJson(res, 400, { error: '缺少必填 query 参数 path' });
      return;
    }
    // M2 文件路径加固：只允许读取 worker 工作目录（workDir）或临时目录内的文件。
    // 目的：阻断控制面/恶意调用方用绝对路径读取 worker 上的任意文件（跨空间数据在共享
    // 节点上主要表现为 /tmp 与 workDir 里的其它空间产物）。符号链接经 realpath 解析后再判。
    const allowedRoots: string[] = [];
    if (this.workDir) {
      allowedRoots.push(
        await fsp.realpath(this.workDir).catch(() => this.workDir),
      );
    }
    allowedRoots.push(await fsp.realpath(os.tmpdir()).catch(() => os.tmpdir()));
    const realPath = await fsp.realpath(filePath).catch(() => null);
    if (!realPath) {
      this.logger.warn(`[exec] file fetch -> ${filePath} (HTTP 404)`);
      sendJson(res, 404, { error: `文件不存在: ${filePath}` });
      return;
    }
    const inAllowedRoot = allowedRoots.some(
      (root) => realPath === root || realPath.startsWith(root + pathSep),
    );
    if (!inAllowedRoot) {
      this.logger.warn(
        `[exec] file fetch -> 拒绝越界路径 ${filePath}（允许根：${allowedRoots.join(', ')}） (HTTP 403)`,
      );
      sendJson(res, 403, { error: '文件路径不在允许的工作目录内' });
      return;
    }
    let stat: { size: number; isFile(): boolean };
    try {
      stat = await fsp.stat(realPath);
    } catch {
      this.logger.warn(`[exec] file fetch -> ${filePath} (HTTP 404)`);
      sendJson(res, 404, { error: `文件不存在: ${filePath}` });
      return;
    }
    if (!stat.isFile()) {
      this.logger.warn(`[exec] file fetch -> ${filePath}（非文件） (HTTP 400)`);
      sendJson(res, 400, { error: `path 不是文件（目录不可读取）: ${filePath}` });
      return;
    }
    if (stat.size > MAX_FILE_FETCH_BYTES) {
      this.logger.warn(`[exec] file fetch -> ${filePath} (HTTP 413)`);
      sendJson(res, 413, { error: `文件超过 ${MAX_FILE_FETCH_BYTES} bytes 上限` });
      return;
    }
    let content: Buffer;
    try {
      content = await fsp.readFile(realPath);
    } catch {
      this.logger.warn(`[exec] file fetch -> ${filePath} (HTTP 404)`);
      sendJson(res, 404, { error: `文件读取失败: ${filePath}` });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(content);
    this.logger.info(`[exec] file fetch -> ${filePath} (HTTP 200)`);
  }

  /**
   * GET /agents?directory=<工作目录>——列出该目录可见的 opencode 原生 agent。
   *
   * 控制面（WorkerClient.listAgents）经本端点拉取，用于 vteam 页面展示与切换。
   * - 鉴权：X-Worker-Token === workerToken（与 GET /file 同规格——未配置 token 一律 401）。
   * - directory 可选；缺省回落 workDir（与执行期 serve cwd 一致，避免列出集合与实际不符）。
   *   实测 serve 按 directory 发现 opencode.json 的 agent 节，per-directory 隔离，
   *   故调用方应传与执行期 prompt_async 相同的 directory。
   * - driver 失败（serve 未就绪/网络错/旧版无该端点）→ 502 {error}，不抛未捕获异常。
   */
  private async handleAgentsList(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] agents list -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    const directory =
      toLocalWorkspacePath((url.searchParams.get('directory') ?? '').trim(), this.workDir) ||
      this.workDir;
    if (!directory) {
      this.logger.warn('[exec] agents list -> 缺少 directory 且未配置 workDir (HTTP 400)');
      sendJson(res, 400, { error: '缺少 query 参数 directory（且 worker 未配置 workDir 回落）' });
      return;
    }
    try {
      const agents = await this.driver.listAgents(directory);
      sendJson(res, 200, { agents });
      this.logger.info(`[exec] agents list -> ${agents.length} 个 (directory=${directory})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] agents list 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * GET /todos?sessionId=<ses_>&directory=<工作目录>——读取 opencode 会话的 todo 执行步骤。
   *
   * 控制面（WorkerClient.listTodos）经本端点拉取，用于计划 Tab 步骤区展示。
   * - 鉴权：X-Worker-Token === workerToken（与 GET /agents 同规格）。
   * - sessionId 必填（opencode ses_ 会话 id，缺失 → 400）；directory 可选透传 serve。
   * - driver 失败（会话不存在/serve 未就绪/旧版无该端点）→ 502 {error}，不抛未捕获异常。
   * - agent 未用 todo 工具 → 200 {todos: []}（正常情况，非错误）。
   */
  private async handleTodosList(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] todos list -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
    if (!sessionId) {
      this.logger.warn('[exec] todos list -> 缺少 sessionId (HTTP 400)');
      sendJson(res, 400, { error: '缺少必填 query 参数 sessionId' });
      return;
    }
    const directory =
      toLocalWorkspacePath((url.searchParams.get('directory') ?? '').trim(), this.workDir) || undefined;
    try {
      const todos = await this.driver.listTodos(sessionId, directory);
      sendJson(res, 200, { todos });
      this.logger.info(`[exec] todos list -> ${todos.length} 个 (session=${sessionId})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] todos list 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * GET /plan-files?directory=——列出任务目录 `.opencode/plans/*.md`（正文内联）。
   *
   * 计划 Tab 唯一数据源：vteam 不自维护计划，文件即真相（opencode 原生约定，
   * plan agent 唯一可写目录）。正文一次下发（Modal 免二次请求），单文件超
   * MAX_PLAN_DOC_BYTES 截断 + truncated 标记。
   * - 鉴权：X-Worker-Token（同 /agents 规格）。
   * - directory 缺省回落 workDir；目录不存在 → 200 {files: []}（agent 还没写过是常态）。
   * - 只收小写 .md 普通文件（子目录/隐藏文件/其他扩展名忽略）；读失败单文件跳过不整单失败。
   */
  private async handlePlanFilesList(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] plan-files list -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    const directory =
      toLocalWorkspacePath((url.searchParams.get('directory') ?? '').trim(), this.workDir) ||
      this.workDir;
    if (!directory) {
      this.logger.warn('[exec] plan-files list -> 缺少 directory 且未配置 workDir (HTTP 400)');
      sendJson(res, 400, { error: '缺少 query 参数 directory（且 worker 未配置 workDir 回落）' });
      return;
    }
    try {
      // 两个候选目录都扫：原生 plan agent 用 .opencode/plans/，新布局用 .vteam/plans/。
      // 同名文件以**先命中的目录**为准（PLAN_DOCS_DIRS 顺序即优先级）。
      const seen = new Set<string>();
      const files: Array<{
        name: string;
        updatedAt: string;
        size: number;
        content: string;
        truncated: boolean;
      }> = [];
      for (const rel of PLAN_DOCS_DIRS) {
        const plansDir = path.join(directory, rel);
        let entries: string[];
        try {
          entries = await fsp.readdir(plansDir);
        } catch {
          // 该目录不存在 = 该位置还没写过计划（常态），继续看下一个
          continue;
        }
        for (const name of entries.sort()) {
          if (!name.endsWith('.md') || name.startsWith('.') || seen.has(name)) {
            continue;
          }
          const full = path.join(plansDir, name);
          try {
            const stat = await fsp.stat(full);
            if (!stat.isFile()) {
              continue;
            }
            const buf = await fsp.readFile(full);
            const truncated = buf.length > MAX_PLAN_DOC_BYTES;
            files.push({
              name,
              updatedAt: stat.mtime.toISOString(),
              size: stat.size,
              content: buf.subarray(0, MAX_PLAN_DOC_BYTES).toString('utf8'),
              truncated,
            });
            seen.add(name);
          } catch {
            // 单文件失败跳过（被删/权限），不整单失败
            continue;
          }
        }
      }
      sendJson(res, 200, { files });
      this.logger.info(
        `[exec] plan-files list -> ${files.length} 个 (directory=${directory}, dirs=${PLAN_DOCS_DIRS.join(',')})`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] plan-files list 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * POST /plan-file {directory, name, content}——把计划文件直传进任务目录。
   *
   * Web"上传计划文件"入口的落点：文件进 `<directory>/.omo/plans/`（`PLAN_DOCS_DIR`，
   * 即 agent 实际读写计划的位置）后，agent 侧立即可读，计划 Tab 下轮询出现。
   * vteam 只做文件同步，不解析内容、不改 agent 行为。
   * - 鉴权：X-Worker-Token（写操作，与 /file 同级敏感）。
   * - 路径穿越防线：name 经 basename + PLAN_DOC_NAME_RE 白名单（`a/../b.md` 类全部 400）。
   * - content 必须为字符串且 ≤ MAX_PLAN_UPLOAD_BYTES，否则 400/413；覆盖写允许。
   */
  private async handlePlanFileWrite(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] plan-file write -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      // 超限：先把手上的请求体读完再回 413。若在 data 事件里立刻 destroy，
      // 客户端还没发完 → 收到 socket hang up 而不是 413（回归：content 超限用例）。
      await drainRequest(req);
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let body: { directory?: unknown; name?: unknown; content?: unknown };
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    const directory = (typeof body.directory === 'string' ? body.directory : '').trim() || this.workDir;
    if (!directory) {
      sendJson(res, 400, { error: '缺少 directory（且 worker 未配置 workDir 回落）' });
      return;
    }
    const rawName = (typeof body.name === 'string' ? body.name : '').trim();
    const safeName = path.basename(rawName);
    // basename 会静默把 `../evil.md` 收敛成 `evil.md`——那样"穿越"虽被化解，但调用方
    // 以为写进了上级目录，实际落点不同。这里显式拒绝任何非纯文件名（含路径分隔符/..），
    // 再把白名单正则作为第二道防线（字符集 + .md 后缀）。
    if (rawName !== safeName || rawName === '.' || rawName === '..') {
      this.logger.warn('[exec] plan-file write -> name 含路径分隔符 (HTTP 400)');
      sendJson(res, 400, { error: 'name 非法：必须是纯文件名，不允许路径分隔符或 ..' });
      return;
    }
    if (!PLAN_DOC_NAME_RE.test(safeName)) {
      this.logger.warn('[exec] plan-file write -> 非法文件名 (HTTP 400)');
      sendJson(res, 400, { error: 'name 非法：仅允许字母数字开头、含字母数字/下划线/点/连字符的 .md 文件名' });
      return;
    }
    if (typeof body.content !== 'string') {
      sendJson(res, 400, { error: 'content 必填（字符串）' });
      return;
    }
    if (Buffer.byteLength(body.content, 'utf8') > MAX_PLAN_UPLOAD_BYTES) {
      sendJson(res, 413, { error: `content 超过 ${MAX_PLAN_UPLOAD_BYTES} bytes 上限` });
      return;
    }
    try {
      const plansDir = path.join(directory, PLAN_DOCS_DIR);
      await fsp.mkdir(plansDir, { recursive: true });
      const full = path.join(plansDir, safeName);
      await fsp.writeFile(full, body.content, 'utf8');
      const stat = await fsp.stat(full);
      sendJson(res, 200, { name: safeName, updatedAt: stat.mtime.toISOString() });
      this.logger.info(`[exec] plan-file write -> ${safeName} (directory=${directory})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[exec] plan-file write 失败: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message });
    }
  }

  /**
   * POST /question-reply：server 下行转发用户对 question/权限确认的回复到 serve。
   * - 鉴权：X-Worker-Token === workerToken（与 GET /file 一致——涉及 serve 会话状态写入，
   *   不能无鉴权放行；未配置 token 一律 401）。
   * - question：{sessionId, requestId, answers} → driver.replyQuestion；answers=null+reject → rejectQuestion
   * - permission：{sessionId, permissionId, response} → driver.replyPermission
   * - 成功后清除去重记录（同一 request 后续若被 serve 重新置 pending 可再次上送）。
   */
  private async handleQuestionReply(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] question-reply -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let payload: QuestionReplyRequestPayload;
    try {
      payload = JSON.parse(raw || '{}') as QuestionReplyRequestPayload;
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (typeof payload.sessionId !== 'string' || payload.sessionId === '') {
      sendJson(res, 400, { error: '缺少必填字段 sessionId' });
      return;
    }
    try {
      if (payload.permissionId) {
        const response = payload.response;
        if (response !== 'once' && response !== 'always' && response !== 'reject') {
          sendJson(res, 400, { error: 'permission 回复需 response ∈ once|always|reject' });
          return;
        }
        await this.driver.replyPermission(payload.sessionId, payload.permissionId, response);
        sendJson(res, 200, { ok: true, kind: 'permission' });
        return;
      }
      if (typeof payload.requestId !== 'string' || payload.requestId === '') {
        sendJson(res, 400, { error: '缺少必填字段 requestId 或 permissionId' });
        return;
      }
      if (payload.reject || payload.answers === null) {
        await this.driver.rejectQuestion(payload.sessionId, payload.requestId);
        sendJson(res, 200, { ok: true, kind: 'question', rejected: true });
        return;
      }
      if (!Array.isArray(payload.answers)) {
        sendJson(res, 400, { error: 'question 回复需 answers: string[][] 或 reject: true' });
        return;
      }
      await this.driver.replyQuestion(payload.sessionId, payload.requestId, payload.answers);
      sendJson(res, 200, { ok: true, kind: 'question' });
    } catch (err) {
      // 404 = serve 已无该 requestId/permissionId（僵尸 pending / 会话失效）→ 透传 404 带
      // code=QUESTION_EXPIRED，server 据此终态落库 + 广播收敛（否则 DB 恒 pending → 前端
      // 无限弹窗 + reply 恒 503 死循环，permission-503 根因）。
      if (err instanceof DriverRequestError && err.status === 404) {
        this.logger.warn(
          `[exec] question-reply 转发失败（requestId 已失效）: ${err.message} (HTTP 404)`,
        );
        // 探测（fb_0000000001/fb_0000000005）：serve 404 有两种去向——
        // ① 请求已被引擎侧处理（自动审批/用户直接确认），会话仍活着；
        // ② 会话已死/请求真消失。server 端拿 probe 区分「已由引擎处理」与
        // 「真过期」，避免把①误报成 QUESTION_EXPIRED 误导主 Agent 无限重试。
        const probe = await this.probeRequestGone(payload);
        sendJson(res, 404, {
          error: err.message,
          code: 'QUESTION_EXPIRED',
          probe,
        });
        return;
      }
      this.logger.warn(
        `[exec] question-reply 转发失败: ${err instanceof Error ? err.message : String(err)} (HTTP 400)`,
      );
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'question-reply 转发失败',
      });
    }
  }

  /**
   * 404 后探测「请求去哪了」（fb_0000000001/fb_0000000005）：查会话当前 pending 列表。
   * - sessionAlive=true + stillPending=false → 请求已被引擎侧处理（自动审批/用户
   *   直接确认），server 应报「已由引擎处理」而非「过期」；
   * - sessionAlive=true + stillPending=true → 罕见竞态（serve 拒收但列表仍在），
   *   server 沿旧逻辑按过期收敛；
   * - 探测失败（会话已死/serve 不可用）→ sessionAlive=null，server 按真过期处理。
   * best-effort：探测自身异常不上抛（只 warn），404 语义保持不变。
   */
  private async probeRequestGone(payload: QuestionReplyRequestPayload): Promise<{
    sessionAlive: boolean | null;
    stillPending: boolean | null;
  }> {
    const result: {
      sessionAlive: boolean | null;
      stillPending: boolean | null;
    } = { sessionAlive: null, stillPending: null };
    try {
      if (payload.permissionId) {
        const pending = await this.driver.listPermissions(payload.sessionId);
        result.sessionAlive = true;
        result.stillPending = pending.some(
          (p) => p.id === payload.permissionId,
        );
      } else if (typeof payload.requestId === 'string' && payload.requestId) {
        const pending = await this.driver.listQuestions(payload.sessionId);
        result.sessionAlive = true;
        result.stillPending = pending.some((q) => q.id === payload.requestId);
      }
    } catch (err) {
      this.logger.warn(
        `[exec] question-reply 探测失败（按无法判定处理）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return result;
  }

  // ---- 会话/模型端点（T10 / 决策 D3：控制面不再直连 opencode）----

  /**
   * POST /sessions——创建被驱动端会话。
   *
   * 控制面此前直连 opencode 的建会话端点（server/src/workers/worker.client.ts），
   * 本端点把它收进 worker：控制面只调 worker，**不再知道 opencode 的会话 wire 形状**。
   * - 鉴权：X-Worker-Token === workerToken（与 /file 同规格；未配置 token 一律 401）。
   * - 请求体：{model?: {providerID, modelID}}（可为空；缺省用被驱动端默认模型）。
   * - 驱动失败按 status 映射（404 → 404 会话失效；其余 → 502），绝不吞成 200。
   */
  private async handleSessionCreate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session create')) {
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      await drainRequest(req);
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let body: CreateSessionRequestPayload;
    try {
      body = JSON.parse(raw || '{}') as CreateSessionRequestPayload;
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
      return;
    }
    const model = parseModelRef(body.model);
    if (model === 'invalid') {
      sendJson(res, 400, { error: 'model 必须是 {providerID, modelID} 对象' });
      return;
    }
    try {
      const sessionId = await this.driver.createSession(model, body.agent, body.system);
      this.recordSessionCreated();
      this.rememberSession(sessionId);
      sendJson(res, 200, { sessionId });
      this.logger.info(`[exec] session create -> ${sessionId}`);
    } catch (err) {
      this.sendDriverError(res, err, 'session create');
    }
  }

  /**
   * GET /sessions/:id/export?sanitize=false——会话迁移导出。
   *
   * - 鉴权：X-Worker-Token；仅 GET。
   * - 调用驱动 exportSession（opencode v2 原生 export 端点）；默认 sanitize=false，
   *   仅 query 显式 true 时脱敏（迁移必须保留原文）。
   * - 响应 200 { data, messageCount, byteSize }；导出超限由驱动抛
   *   SESSION_EXPORT_TOO_LARGE/413 → 本端点映射 413；其余驱动错误走 sendDriverError。
   * - 日志只记 sessionId/messageCount/byteSize，不打印 transcript 内容。
   */
  private async handleSessionExport(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session export')) {
      return;
    }
    if (typeof this.driver.exportSession !== 'function') {
      sendJson(res, 501, { error: '当前引擎不支持会话导出' });
      return;
    }
    const sanitize = url.searchParams.get('sanitize') === 'true';
    try {
      const result = await this.driver.exportSession(sessionId, { sanitize });
      sendJson(res, 200, result);
      this.logger.info(
        `[exec] session export -> sessionId=${sessionId} messageCount=${result.messageCount} byteSize=${result.byteSize}`,
      );
    } catch (err) {
      if (
        err instanceof DriverRequestError &&
        (err.code === 'SESSION_EXPORT_TOO_LARGE' || err.status === 413)
      ) {
        this.logger.warn(`[exec] session export 超限 -> sessionId=${sessionId}`);
        sendJson(res, 413, { error: err.message, code: 'SESSION_EXPORT_TOO_LARGE' });
        return;
      }
      this.sendDriverError(res, err, 'session export');
    }
  }

  /**
   * POST /sessions/import——会话迁移导入（保留原 ses_ id）。
   *
   * - 鉴权：X-Worker-Token；仅 POST。
   * - 请求体上限独立于 maxBodyBytes（默认 64MB），超限 413。
   * - 接受 { data: {info, messages}, directory? }，并容错顶层 { info, messages, directory? }。
   * - directory 若提供：必须在 worker workDir 内（词法 + realpath 双校验，防符号链接逃逸），
   *   校验通过后 mkdir -p 再交给驱动（opencode 要求目录已存在）。
   * - 响应 200 { sessionId, messageCount }；409 冲突透传 { error:'SESSION_IMPORT_CONFLICT', sessionId?, message }。
   * - 日志只记 sessionId/messageCount/byteSize。
   */
  private async handleSessionImport(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session import')) {
      return;
    }
    if (typeof this.driver.importSession !== 'function') {
      await drainRequest(req);
      sendJson(res, 501, { error: '当前引擎不支持会话导入' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxSessionImportBytes);
    } catch (err) {
      await drainRequest(req);
      this.logger.warn('[exec] session import -> 请求体超限 (HTTP 413)');
      sendJson(res, 413, {
        error: err instanceof Error ? err.message : '请求体过大',
      });
      return;
    }
    const byteSize = Buffer.byteLength(raw, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
      return;
    }
    const body = parsed as SessionImportRequest & {
      info?: unknown;
      messages?: unknown;
    };
    let dataCandidate: unknown;
    if (body.data !== undefined) {
      dataCandidate = body.data;
    } else if (body.info !== undefined || body.messages !== undefined) {
      dataCandidate = { info: body.info, messages: body.messages };
    }
    if (
      !dataCandidate ||
      typeof dataCandidate !== 'object' ||
      Array.isArray(dataCandidate)
    ) {
      sendJson(res, 400, {
        error: '缺少必填字段 data（须含 info 与 messages）',
      });
      return;
    }
    const dataObj = dataCandidate as { info?: unknown; messages?: unknown };
    if (
      !dataObj.info ||
      typeof dataObj.info !== 'object' ||
      Array.isArray(dataObj.info)
    ) {
      sendJson(res, 400, { error: 'data.info 必须是对象' });
      return;
    }
    if (!Array.isArray(dataObj.messages)) {
      sendJson(res, 400, { error: 'data.messages 必须是数组' });
      return;
    }
    const transcript = dataCandidate as SessionTransferData;

    let directory: string | undefined;
    if (body.directory !== undefined && body.directory !== null) {
      if (typeof body.directory !== 'string') {
        sendJson(res, 400, { error: 'directory 必须是字符串' });
        return;
      }
      const resolved = await this.resolveSessionImportDirectory(body.directory);
      if (resolved.error !== undefined) {
        const status = resolved.status ?? 400;
        this.logger.warn(
          `[exec] session import -> directory 校验失败 (HTTP ${status})`,
        );
        sendJson(res, status, { error: resolved.error });
        return;
      }
      directory = resolved.directory;
    }

    try {
      const result = await this.driver.importSession(transcript, directory);
      this.rememberSession(result.sessionId);
      const response: SessionImportResponse = {
        sessionId: result.sessionId,
        messageCount: result.messageCount,
      };
      sendJson(res, 200, response);
      this.logger.info(
        `[exec] session import -> sessionId=${response.sessionId} messageCount=${response.messageCount} byteSize=${byteSize}`,
      );
    } catch (err) {
      if (
        err instanceof DriverRequestError &&
        (err.status === 409 || err.code === 'SESSION_IMPORT_CONFLICT')
      ) {
        const infoId =
          typeof transcript.info?.id === 'string' && transcript.info.id !== ''
            ? transcript.info.id
            : undefined;
        const conflictBody: Record<string, unknown> = {
          error: 'SESSION_IMPORT_CONFLICT',
          message: err.message,
        };
        if (infoId !== undefined) {
          conflictBody.sessionId = infoId;
        }
        this.logger.warn(
          `[exec] session import 冲突 -> sessionId=${infoId ?? '-'} messageCount=${transcript.messages.length} byteSize=${byteSize}`,
        );
        sendJson(res, 409, conflictBody);
        return;
      }
      this.sendDriverError(res, err, 'session import');
    }
  }

  /** 校验并准备工作目录内的导入目标目录（词法 + realpath 包含性校验；mkdir -p）。 */
  private async resolveSessionImportDirectory(
    rawDirectory: string,
  ): Promise<{ directory?: string; status?: number; error?: string }> {
    const trimmed = rawDirectory.trim();
    if (trimmed === '') {
      return {};
    }
    if (!this.workDir) {
      return { status: 400, error: '未配置 worker 工作目录，无法校验 directory' };
    }
    const workRoot = path.resolve(this.workDir);
    await fsp.mkdir(workRoot, { recursive: true }).catch(() => undefined);
    const rootReal = await fsp.realpath(workRoot).catch(() => workRoot);
    const mapped = toLocalWorkspacePath(trimmed, this.workDir);
    const target = path.isAbsolute(mapped)
      ? path.resolve(mapped)
      : path.resolve(rootReal, mapped);
    const isInside = (candidate: string, root: string): boolean => {
      const prefix = root.endsWith(pathSep) ? root : root + pathSep;
      return candidate === root || candidate.startsWith(prefix);
    };
    if (!isInside(target, workRoot) && !isInside(target, rootReal)) {
      return { status: 403, error: 'directory 必须在 worker 工作目录内' };
    }
    // 在 mkdir 之前先检查最近的已存在祖先，避免经由符号链接父路径在工作目录外建目录。
    let probe = target;
    while (true) {
      const realAncestor = await fsp.realpath(probe).catch(() => null);
      if (realAncestor !== null) {
        if (!isInside(realAncestor, rootReal)) {
          return { status: 403, error: 'directory 必须在 worker 工作目录内' };
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }
    try {
      await fsp.mkdir(target, { recursive: true });
    } catch (err) {
      return {
        status: 400,
        error: `directory 创建失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const realTarget = await fsp.realpath(target).catch(() => null);
    if (realTarget === null || !isInside(realTarget, rootReal)) {
      return { status: 403, error: 'directory 必须在 worker 工作目录内' };
    }
    return { directory: realTarget };
  }

  /**
   * DELETE /sessions/:id——删除引擎侧会话（会话迁移成功后清理源会话）。
   *
   * - 鉴权：X-Worker-Token；仅 DELETE。
   * - 驱动删除 404（会话已不存在）按幂等成功处理，仍返回 200 { deleted: true }。
   */
  private async handleSessionDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (req.method !== 'DELETE') {
      sendJson(res, 405, { error: `仅支持 DELETE，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session delete')) {
      return;
    }
    if (typeof this.driver.deleteSession !== 'function') {
      await drainRequest(req);
      sendJson(res, 501, { error: '当前引擎不支持删除会话' });
      return;
    }
    await drainRequest(req);
    try {
      await this.driver.deleteSession(sessionId);
      this.knownSessions.delete(sessionId);
      this.logger.info(`[exec] session delete -> sessionId=${sessionId}`);
      sendJson(res, 200, { deleted: true });
    } catch (err) {
      if (err instanceof DriverRequestError && err.status === 404) {
        this.knownSessions.delete(sessionId);
        this.logger.info(
          `[exec] session delete -> sessionId=${sessionId}（不存在，幂等成功）`,
        );
        sendJson(res, 200, { deleted: true });
        return;
      }
      this.sendDriverError(res, err, 'session delete');
    }
  }

  /**
   * POST /sessions/:id/prompt——向会话下发一条提示。
   *
   * ⚠️ **语义**：本端点是「**持久化入队**」，**不是**「同步执行」——响应只表示
   * 「已被收件箱收下」，**不代表 agent 已答复**。终态只能看事件或再读消息端点。
   * - 鉴权：X-Worker-Token（与 /file 同规格）。
   * - `delivery`（steer|queue）**原样透传**给驱动（投递策略是 vteam 侧语义，
   *   被驱动端不支持时由驱动自行忽略）。
   * - 响应回带驱动回执的**收件条目 id**（被驱动端无回执概念时缺席，不编造）。
   */
  private async handleSessionPrompt(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session prompt')) {
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      await drainRequest(req);
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let payload: SessionPromptRequestPayload;
    try {
      payload = JSON.parse(raw || '{}') as SessionPromptRequestPayload;
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
      return;
    }
    if (payload.prompt === undefined || payload.prompt === null) {
      sendJson(res, 400, { error: '缺少必填字段 prompt' });
      return;
    }
    if (typeof payload.prompt !== 'string' && !Array.isArray(payload.prompt)) {
      sendJson(res, 400, { error: 'prompt 必须是字符串或内容单元数组' });
      return;
    }
    const delivery = payload.delivery;
    if (delivery !== undefined && delivery !== 'steer' && delivery !== 'queue') {
      sendJson(res, 400, { error: 'delivery 必须是 steer|queue' });
      return;
    }
    const model = parseModelRef(payload.model);
    if (model === 'invalid') {
      sendJson(res, 400, { error: 'model 必须是 {providerID, modelID} 对象' });
      return;
    }
    try {
      const result = await this.driver.sendMessage(sessionId, {
        model: model ?? null,
        agent: payload.agent,
        parts: normalizeParts(payload.prompt),
        directory: payload.directory,
        system: payload.system,
        delivery,
      });
      const body: SessionPromptResponsePayload = { sessionId, admitted: true };
      if (result?.messageId) {
        body.messageId = result.messageId;
      }
      // 投递策略以**驱动回执**为准（被驱动端可能调整过）；驱动不回报时退回请求值。
      const effectiveDelivery = result?.delivery ?? delivery;
      if (effectiveDelivery) {
        body.delivery = effectiveDelivery;
      }
      sendJson(res, 200, body);
      this.logger.info(
        `[exec] session prompt -> 已入队 (session=${sessionId}, delivery=${effectiveDelivery ?? 'default'}, messageId=${body.messageId ?? '-'})`,
      );
    } catch (err) {
      this.sendDriverError(res, err, 'session prompt');
    }
  }

  /**
   * POST /sessions/:id/abort——中断会话当前这一轮。
   *
   * **幂等**：对未知/已结束的会话调用一律**成功**（驱动契约保证 abort 不抛错；
   * 万一驱动回 404 也按「没什么可中断的」收敛为成功），绝不因会话不在而报错。
   * - 鉴权：X-Worker-Token（与 /file 同规格）。
   * - 无请求体。
   */
  private async handleSessionAbort(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session abort')) {
      return;
    }
    await drainRequest(req);
    try {
      const result: unknown = await this.driver.abort(sessionId);
      const body: SessionAbortResponsePayload = {
        sessionId,
        interrupted: readInterruptedFlag(result),
      };
      sendJson(res, 200, body);
      this.logger.info(
        `[exec] session abort -> ${body.interrupted ? '已中断在飞轮次' : '无在飞轮次'} (session=${sessionId})`,
      );
    } catch (err) {
      if (err instanceof DriverRequestError && err.status === 404) {
        this.logger.info(
          `[exec] session abort -> 会话不存在/已结束，幂等成功 (session=${sessionId})`,
        );
        sendJson(res, 200, { sessionId, interrupted: false });
        return;
      }
      this.sendDriverError(res, err, 'session abort');
    }
  }

  /**
   * GET /sessions/:id/messages——读会话消息（可分页）。
   *
   * - 鉴权：X-Worker-Token（与 /file 同规格）。
   * - 分页 query：limit / order / cursor，**原样透传**给驱动（被驱动端不支持
   *   分页时由驱动自行忽略）。
   * - 返回 vteam 渲染模型形状的消息数组（不是被驱动端的原始包装）。
   */
  private async handleSessionMessages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    url: URL,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session messages')) {
      return;
    }
    const query = parseMessagesQuery(url);
    if (query === null) {
      sendJson(res, 400, {
        error:
          '分页参数非法：limit/maxPartChars 必须是正整数，order 必须是 asc|desc',
      });
      return;
    }
    try {
      const messages = await this.fetchSessionMessages(sessionId, query);
      const body: SessionMessagesResponsePayload = { sessionId, messages };
      sendJson(res, 200, body);
      this.logger.info(
        `[exec] session messages -> ${messages.length} 条` +
          ` (session=${sessionId}` +
          (query.maxPartChars !== undefined
            ? `, maxPartChars=${query.maxPartChars}`
            : '') +
          ')',
      );
    } catch (err) {
      this.sendDriverError(res, err, 'session messages');
    }
  }

  /**
   * GET /sessions/:id/info——当前模型会话统计（成员详情右侧面板）。
   *
   * 优先用驱动 `getSessionInfo`（opencode v2：Session.Info + /context）；
   * 不支持该能力的驱动（dsh 等）回落到 getMessages 汇总（模型/词元/成本/消息数），
   * 保证右侧面板在所有引擎上都有可展示数据。
   */
  private async handleSessionInfo(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session info')) {
      return;
    }
    try {
      const info =
        typeof this.driver.getSessionInfo === 'function'
          ? await this.driver.getSessionInfo(sessionId)
          : await this.fallbackSessionInfo(sessionId);
      sendJson(res, 200, { sessionId, ...info });
    } catch (err) {
      this.sendDriverError(res, err, 'session info');
    }
  }

  /**
   * POST /sessions/:id/compact——手动压缩会话上下文（成员面板「压缩会话」按钮）。
   *
   * 复用驱动 compactSession + beginCompactionWatch：POST compact 默认会唤醒会话执行
   * 压缩，因此先建立终态观察器再发请求，等待真实 ended/failed 信号（最长 45s，避免
   * 超出 WorkerClient 60s 请求超时）；返回结构化结果供前端反馈。
   */
  private async handleSessionCompact(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'session compact')) {
      return;
    }
    const compactable = this.driver as unknown as {
      compactSession?: (
        sid: string,
        delivery?: 'steer' | 'queue',
      ) => Promise<void>;
      beginCompactionWatch?: (
        sid: string,
        sinceMs: number,
      ) => {
        wait(timeoutMs: number): Promise<{
          status: 'ended' | 'failed' | 'timeout' | 'cancelled';
          reason?: string;
        }>;
        cancel(): void;
      };
      getContextInfo?: (sid: string) => Promise<{
        tokenEstimate: number | null;
      }>;
    };
    if (typeof compactable.compactSession !== 'function') {
      const payload: SessionCompactResponsePayload = {
        sessionId,
        status: 'unsupported',
        reason: '当前引擎不支持手动压缩会话',
      };
      sendJson(res, 200, payload);
      return;
    }
    let watcher:
      | {
          wait(timeoutMs: number): Promise<{
            status: 'ended' | 'failed' | 'timeout' | 'cancelled';
            reason?: string;
          }>;
          cancel(): void;
        }
      | undefined;
    try {
      watcher = compactable.beginCompactionWatch?.(sessionId, Date.now());
      const tokensBefore =
        (await compactable.getContextInfo?.(sessionId))?.tokenEstimate ?? null;
      this.logger.info(
        `[compact] 手动压缩开始 session=${sessionId} tokensBefore=${tokensBefore ?? '-'}`,
      );
      await compactable.compactSession(sessionId, 'steer');
      const waited = watcher
        ? await watcher.wait(45_000)
        : { status: 'timeout' as const };
      const tokensAfter =
        (await compactable.getContextInfo?.(sessionId))?.tokenEstimate ?? null;
      let payload: SessionCompactResponsePayload;
      if (waited.status === 'ended') {
        this.logger.info(
          `[compact] 手动压缩完成 session=${sessionId} tokensBefore=${tokensBefore ?? '-'} tokensAfter=${tokensAfter ?? '-'}`,
        );
        payload = {
          sessionId,
          status: 'compacted',
          tokensBefore,
          tokensAfter,
        };
      } else if (waited.status === 'failed') {
        this.logger.warn(
          `[compact] 手动压缩失败 session=${sessionId}: ${waited.reason ?? '-'}`,
        );
        payload = {
          sessionId,
          status: 'failed',
          reason: waited.reason ?? 'opencode 压缩失败',
          tokensBefore,
          tokensAfter,
        };
      } else {
        this.logger.warn(
          `[compact] 手动压缩等待${waited.status === 'cancelled' ? '取消' : '超时'} session=${sessionId}`,
        );
        payload = {
          sessionId,
          status: 'timeout',
          reason:
            waited.status === 'cancelled' ? '压缩已取消' : '压缩等待超时',
          tokensBefore,
          tokensAfter,
        };
      }
      sendJson(res, 200, payload);
    } catch (err) {
      this.sendDriverError(res, err, 'session compact');
    } finally {
      watcher?.cancel();
    }
  }

  /** 驱动未实现 getSessionInfo 时的通用回落：从 getMessages 汇总。 */
  private async fallbackSessionInfo(
    sessionId: string,
  ): Promise<DriverSessionInfo> {
    const messages = await this.driver.getMessages(sessionId);
    const tokens = {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    let cost: number | null = null;
    let providerID: string | null = null;
    let modelID: string | null = null;
    let createdAt: number | null = null;
    let updatedAt: number | null = null;
    let userMessageCount = 0;
    let assistantMessageCount = 0;
    let contextTokens: number | null = null;
    for (const msg of messages) {
      if (msg.info.role === 'user') userMessageCount += 1;
      if (msg.info.role === 'assistant') assistantMessageCount += 1;
      if (msg.info.providerID && msg.info.modelID) {
        providerID = msg.info.providerID;
        modelID = msg.info.modelID;
      }
      const created = msg.info.time?.created;
      if (typeof created === 'number' && Number.isFinite(created)) {
        createdAt = createdAt === null ? created : Math.min(createdAt, created);
        updatedAt = updatedAt === null ? created : Math.max(updatedAt, created);
      }
      for (const part of msg.parts ?? []) {
        if (typeof part.cost === 'number' && Number.isFinite(part.cost)) {
          cost = (cost ?? 0) + part.cost;
        }
        const pt = part.tokens;
        if (!pt) continue;
        const input = Math.max(0, pt.input ?? 0);
        const output = Math.max(0, pt.output ?? 0);
        const reasoning = Math.max(0, pt.reasoning ?? 0);
        const cacheRead = Math.max(0, pt.cache?.read ?? 0);
        const cacheWrite = Math.max(0, pt.cache?.write ?? 0);
        tokens.input += input;
        tokens.output += output;
        tokens.reasoning += reasoning;
        tokens.cache.read += cacheRead;
        tokens.cache.write += cacheWrite;
        const est = input + cacheRead;
        contextTokens =
          contextTokens === null ? est : Math.max(contextTokens, est);
      }
    }
    return {
      title: null,
      agent: null,
      providerID,
      modelID,
      cost,
      tokens,
      createdAt,
      updatedAt,
      messageCount: messages.length,
      userMessageCount,
      assistantMessageCount,
      contextTokens,
    };
  }

  /**
   * GET /models——模型目录（vteam 自有形状）。
   *
   * ⚠️ 刻意**不返回**被驱动端的原始包装（v2 是 `{location, data}`）——那是被驱动端的
   * wire 形状，控制面不该知道它（决策 D3）。这里返回 vteam 自己的模型条目数组。
   * - 鉴权：X-Worker-Token（与 /file 同规格）。
   */
  private async handleModelsList(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'models list')) {
      return;
    }
    try {
      const models: WorkerModelInfo[] = await this.driver.listModels();
      sendJson(res, 200, { models });
      this.logger.info(`[exec] models list -> ${models.length} 个`);
    } catch (err) {
      this.sendDriverError(res, err, 'models list');
    }
  }

  /**
   * GET /integrations——opencode 集成注册表（**可配置 provider 全集**，实测 239 项）。
   *
   * 为什么单独开这个端点：`GET /models` 只报**已在跑的模型**（目录里有的 provider），
   * 而 `opencode-go` 这类内置集成没有模型行 ⇒ 控制面此前无从得知「还有哪些 provider
   * 可以配 apikey」（管理页显示不全的根因）。本端点从被驱动端的集成注册表取全集，
   * 归一成 vteam 自有形状（D3：不透传 `methods`/`connections` 包装，**无 secret**）。
   * - 鉴权：X-Worker-Token（与 /models 同规格）。
   * - 失败语义：驱动层出错 → `sendDriverError` 回非 2xx，由控制面降级为
   *   `items=[] + degraded`（列表类端点不阻断页面，同 `listModels` 的调用方约定）。
   */
  private async handleIntegrationsList(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: `仅支持 GET，收到 ${req.method}` });
      return;
    }
    if (!this.checkWorkerToken(req, res, 'integrations list')) {
      return;
    }
    try {
      const integrations: WorkerIntegrationInfo[] =
        await this.driver.listIntegrations();
      sendJson(res, 200, { integrations });
      this.logger.info(`[exec] integrations list -> ${integrations.length} 个`);
    } catch (err) {
      this.sendDriverError(res, err, 'integrations list');
    }
  }

  /** 会话类端点的动作分发（path 段已解析出 id + action）。 */
  private async handleSessionAction(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: { id: string; action: string },
    url: URL,
  ): Promise<void> {
    if (route.action === 'prompt') {
      await this.handleSessionPrompt(req, res, route.id);
      return;
    }
    if (route.action === 'abort') {
      await this.handleSessionAbort(req, res, route.id);
      return;
    }
    if (route.action === 'messages') {
      await this.handleSessionMessages(req, res, route.id, url);
      return;
    }
    if (route.action === 'info') {
      await this.handleSessionInfo(req, res, route.id);
      return;
    }
    if (route.action === 'compact') {
      await this.handleSessionCompact(req, res, route.id);
      return;
    }
    if (route.action === 'export') {
      await this.handleSessionExport(req, res, route.id, url);
      return;
    }
    sendJson(res, 404, { error: `未支持的路径: /sessions/:id/${route.action}` });
  }

  /**
   * 拉取会话消息（**可选分页**透传）。
   *
   * 分页是被驱动端 v2 才有的能力（上游消息端点是游标分页），v1 驱动忽略该参数——
   * 故分页入参对驱动是可选的，缺省即「取全部」。
   */
  private async fetchSessionMessages(
    sessionId: string,
    query: SessionMessagesQuery,
  ): Promise<DriverMessage[]> {
    // maxPartChars 是 worker 出口的截断参数，**不下发**给驱动（驱动只认分页三参）；
    // 未传时把原 query 原样透传，保持既有行为逐字节不变。
    const driverQuery =
      query.maxPartChars === undefined
        ? query
        : {
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(query.order ? { order: query.order } : {}),
            ...(query.cursor ? { cursor: query.cursor } : {}),
          };
    const messages = await this.driver.getMessages(sessionId, driverQuery);
    if (query.maxPartChars === undefined) {
      // 未传参数：完整返回（worker-dispatcher 轮询等调用方依赖完整内容）
      return messages;
    }
    // 在 worker 出口做与服务端 capPartPayloads 同口径的截断（纯函数，不 mutate 驱动结果）
    return capMessageParts(messages, { maxChars: query.maxPartChars });
  }

  /**
   * X-Worker-Token 校验（会话/模型端点共用；与 /file 同规格）。
   *
   * 未配置 workerToken → 一律 401（**fail closed**：宁可拒绝，也不裸奔）。
   */
  private checkWorkerToken(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    label: string,
  ): boolean {
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn(`[exec] ${label} -> 拒绝（X-Worker-Token 无效） (HTTP 401)`);
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return false;
    }
    return true;
  }

  /**
   * 驱动失败 → HTTP 响应（会话/模型端点共用）。
   *
   * | 驱动 status | HTTP | body |
   * |---|---|---|
   * | 404 | 404 | {error, code:'SESSION_NOT_FOUND'} |
   * | 429 | 429 | {error, code:'RATE_LIMITED'} |
   * | 401 / 403 | 502 | {error, code:'UPSTREAM_UNAUTHORIZED'} |
   * | 其它 / 无 | 502 | {error} |
   *
   * 为什么 404 原样透传：控制面据此判定「会话已失效」并走重建路径（与 exec-server
   * 内部的 isSessionNotFound 同口径）。为什么 401 不透传成 401：那是**被驱动端**拒了
   * worker 的凭据（worker↔被驱动端的配置问题），透传成 401 会让控制面误判成
   * 「自己的 worker token 不对」。
   */
  private sendDriverError(
    res: http.ServerResponse,
    err: unknown,
    label: string,
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof DriverRequestError && err.status === 404) {
      this.logger.warn(`[exec] ${label} 失败（会话失效）: ${message} (HTTP 404)`);
      sendJson(res, 404, { error: message, code: 'SESSION_NOT_FOUND' });
      return;
    }
    if (err instanceof DriverRequestError && err.status === 429) {
      this.logger.warn(`[exec] ${label} 失败（上游限流）: ${message} (HTTP 429)`);
      sendJson(res, 429, { error: message, code: 'RATE_LIMITED' });
      return;
    }
    if (
      err instanceof DriverRequestError &&
      (err.status === 401 || err.status === 403)
    ) {
      this.logger.warn(`[exec] ${label} 失败（被驱动端鉴权失败）: ${message} (HTTP 502)`);
      sendJson(res, 502, { error: message, code: 'UPSTREAM_UNAUTHORIZED' });
      return;
    }
    this.logger.warn(`[exec] ${label} 失败: ${message} (HTTP 502)`);
    sendJson(res, 502, { error: message });
  }

  // ---- 执行链路 ----

  /**
   * POST /secret-command：token 保护的敏感命令同步执行端点（sensitive-command-tool todo 4）。
   *
   * - 鉴权/方法/体积分支：非 POST 405；缺/错 X-Worker-Token 或未配置 token 401；
   *   超 maxBodyBytes 413（先排空再回包）；坏 JSON 400。
   * - 执行：同步 `runSensitiveCommand({workDir, signal})`；`SensitiveCommandError`
   *   按 code 映射固定 400 文案（不透传 err.message）。命令自身成功/失败/超时以
   *   200 结构化结果表达。响应只含 SensitiveCommandOutput 派生字段 + requestId，
   *   不含渲染命令/argv/cwd/secrets；访问日志只记状态与 code，不记请求体。
   * - 幂等：条目在任何 await 之前登记 → 重复/并发提交共用同一 promise，绝不二次执行；
   *   同 requestId 同归属回放既有结果，不同归属 409。
   */
  private async handleSecretCommand(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: `仅支持 POST，收到 ${req.method}` });
      return;
    }
    const token = req.headers['x-worker-token'];
    if (!this.workerToken || typeof token !== 'string' || token !== this.workerToken) {
      this.logger.warn('[exec] secret-command -> 拒绝（X-Worker-Token 无效） (HTTP 401)');
      sendJson(res, 401, { error: 'X-Worker-Token 无效' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (err) {
      await drainRequest(req);
      this.logger.warn('[exec] secret-command -> 请求体超限 (HTTP 413)');
      sendJson(res, 413, { error: err instanceof Error ? err.message : '请求体过大' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      this.logger.warn('[exec] secret-command -> 请求体非法 JSON (HTTP 400)');
      sendJson(res, 400, { error: '请求体必须是合法 JSON' });
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.logger.warn('[exec] secret-command -> 请求体非对象 (HTTP 400)');
      sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
      return;
    }
    const payload = parsed as SecretCommandRequestPayload;
    if (typeof payload.requestId !== 'string' || payload.requestId === '') {
      this.logger.warn('[exec] secret-command -> 缺少 requestId (HTTP 400)');
      sendJson(res, 400, { error: '缺少必填字段 requestId' });
      return;
    }
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const existing = this.secretCommands.get(payload.requestId);
    if (existing !== undefined) {
      if (existing.taskId !== taskId || existing.sessionId !== sessionId) {
        this.logger.warn('[exec] secret-command -> requestId 归属冲突 (HTTP 409)');
        sendJson(res, 409, { error: 'requestId 已被其他归属使用' });
        return;
      }
      const replay = await existing.result;
      sendJson(res, replay.status, replay.body);
      return;
    }

    const controller = new AbortController();
    // 客户端提前断开 → 中止执行（模块对进程组 SIGKILL），不留孤儿长命令。
    const onClientGone = (): void => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.on('close', onClientGone);
    try {
      const record: SecretCommandRecord = {
        taskId,
        sessionId,
        settled: false,
        result: this.executeSecretCommand(payload, controller.signal),
      };
      this.secretCommands.set(payload.requestId, record);
      this.evictSecretCommandCache();
      void record.result.then(
        () => {
          record.settled = true;
        },
        () => {
          record.settled = true;
        },
      );
      const outcome = await record.result;
      this.logger.info(`[exec] secret-command -> 完成 (HTTP ${outcome.status})`);
      sendJson(res, outcome.status, outcome.body);
    } finally {
      res.removeListener('close', onClientGone);
    }
  }

  /** 淘汰最旧的已落定幂等记录，把表长限制在 SECRET_COMMAND_CACHE_MAX（在途记录不淘汰）。 */
  private evictSecretCommandCache(): void {
    while (this.secretCommands.size > SECRET_COMMAND_CACHE_MAX) {
      let evicted = false;
      for (const [key, record] of this.secretCommands) {
        if (record.settled) {
          this.secretCommands.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        return;
      }
    }
  }

  /** 执行单次敏感命令并归一为 HTTP 结果；永不 reject（意外错误也走固定文案 500）。 */
  private async executeSecretCommand(
    payload: SecretCommandRequestPayload,
    signal: AbortSignal,
  ): Promise<SecretCommandResult> {
    try {
      const output = await runSensitiveCommand(
        {
          commandTemplate: payload.commandTemplate,
          secrets: payload.secrets,
          cwd: payload.cwd,
          timeoutMs: payload.timeoutMs,
        },
        { workDir: this.workDir, signal },
      );
      return { status: 200, body: toSecretCommandResponse(payload.requestId, output) };
    } catch (err) {
      if (err instanceof SensitiveCommandError) {
        this.logger.warn(`[exec] secret-command -> 拒绝（${err.code}） (HTTP 400)`);
        return {
          status: 400,
          body: {
            error: SECRET_COMMAND_REJECTIONS[err.code] ?? SECRET_COMMAND_REJECTIONS.invalid_input,
            code: err.code,
          },
        };
      }
      // 意外错误的 message 可能携带动态片段：响应与日志都只用固定文案。
      this.logger.warn('[exec] secret-command 执行异常 (HTTP 500)');
      return { status: 500, body: { error: 'internal error' } };
    }
  }

  /**
   * fire-and-forget 执行：驱动 serve + 事件按序上送 + trackInstance 计数。
   * 所有错误路径（createSession/sendMessage 失败、awaitCompletion 首字超时/异常）统一
   * 收敛为 error 事件 + session.updated(failed)；绝不向上抛（异步任务无捕获方）。
   */
  private recordSessionCreated(): void {
    try {
      this.runtimeMetrics?.onSessionCreated?.();
    } catch {
      // 指标回调失败不影响执行主链
    }
  }

  private async runExecution(payload: ExecuteRequestPayload): Promise<void> {
    // metric：load.instances = 去重活跃会话数，必须有稳定的会话键。执行开始时优先用
    // 请求 sessionId；无请求会话（新建）用临时 anon 键先入账，createSession 成功后再
    // 重键到真实 opencode 会话 id（见下方 trackInstanceRekey），finally 用最终键 end。
    let sessionKey =
      payload.sessionId || `anon-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    trackInstanceStart(sessionKey);
    const turnStartedAt = Date.now();
    let turnOutcomeRecorded = false;
    const recordTurnOutcome = (
      outcome: 'ok' | 'error' | 'timeout' | 'cancelled',
    ): void => {
      if (turnOutcomeRecorded) return;
      turnOutcomeRecorded = true;
      try {
        this.runtimeMetrics?.onTurnFinished?.(outcome, Date.now() - turnStartedAt);
      } catch {
        // 指标回调失败不影响执行主链
      }
    };
    let opencodeSessionId = payload.sessionId ?? '';
    // 终态闸门：事件路（durable 的 session.execution.*）与轮询路（消息终态）**共用**
    // 这一个判定出口——两条路都到得了时，只允许发一次终态事件。声明在 try 之外，
    // 失败分支（catch）也要读它。
    let gate = new RunTerminalGate();
    // 终态是否已开始上送（成功路径发出 session.updated(idle) 之前置位）：失败兜底
    // 「补发 task.completed」只在**终态还没发过**时允许——否则一轮会出现两条 idle。
    let terminalEmitted = false;
    try {
      // is_0000000010：worker 侧兜底创建目录（server 与 worker 可能不共享文件系统，
      // server 侧 mkdir 无效——目录由 worker 执行端点确保存在，持久卷挂载 /data/vteam-worker）。
      if (payload.directory) {
        await fsp.mkdir(payload.directory, { recursive: true });
      }
      if (payload.executionConfig) {
        this.logger.info(
          `[exec] executionConfig received permissions=${Object.keys(payload.executionConfig.permissions).length} writePaths=${payload.executionConfig.writePaths.length}`,
        );
        if (payload.directory) {
          try {
            const cfg = JSON.stringify({ executionConfig: payload.executionConfig }, null, 2);
            await fsp.writeFile(`${payload.directory}/.execution-config.json`, cfg, 'utf8');
          } catch {}
        }
      }
      if (!opencodeSessionId) {
        // P6：把 vteam 的 agent 身份作为 **preset** 传入（多角色共享运行时）
        // P6：把 agent 身份 + **完整角色提示词** 一起交给驱动 →
        // 会作为该会话专属 preset 的 persona 注册（多角色共享运行时、零重启）
        opencodeSessionId = await this.driver.createSession(
          payload.model,
          payload.agent,
          payload.system,
        );
        this.recordSessionCreated();
        // metric：临时 anon 键迁移到真实 opencode 会话 id，保证 finally 能用同一键 end。
        trackInstanceRekey(sessionKey, opencodeSessionId);
        sessionKey = opencodeSessionId;
      }
      // 模型路由对齐（**每个回合都做**，不只新建会话时）。
      //
      // 复用会话时不会走 createSession => 原先改了成员模型也不生效（用户实测：
      // 必须停会话再发），且日志出现 config=glm-5.2 serve=glm-5.3 的漂移。
      // 驱动若实现该可选能力则由它保证幂等（目标一致时不动运行时）。
      {
        const routable = this.driver as unknown as {
          ensureModel?: (model: { providerID: string; modelID: string } | null) => Promise<void>;
          ensureModelFor?: (
            sessionId: string,
            model: { providerID: string; modelID: string } | null,
          ) => Promise<void>;
        };
        const desired = parseModelRef(payload.model);
        if (desired !== 'invalid' && desired != null) {
          try {
            // dsh 池驱动：按会话定位所属角色运行时；单驱动（opencode）无此方法则跳过
            if (typeof routable.ensureModelFor === 'function') {
              await routable.ensureModelFor(opencodeSessionId, desired);
            } else if (typeof routable.ensureModel === 'function') {
              await routable.ensureModel(desired);
            }
          } catch (err) {
            // 对齐失败不阻断本轮执行：驱动内部已有重启兜底，最坏是沿用旧模型
            this.logger.warn(`[exec] 模型路由对齐失败：${(err as Error).message}`);
          }
        }
      }
      // Per-agent browser isolation (option A)：按 opencode 会话预建 profile
      // 落点 browser-profiles/<scope>/（scope 派生规则见 browser-tools.ts
      // resolveBrowserScopeId；shim 运行时以 ToolContext.sessionID 取同一 scope，
      // 此处预建只为早失败可观测——best-effort，失败不阻断执行）。
      if (this.browserProfileRoot) {
        ensureBrowserProfileDir(
          this.browserProfileRoot,
          resolveBrowserScopeId({
            sessionId: opencodeSessionId,
            directory: payload.directory,
            agent: payload.agent,
          }),
        );
      }

      // 会话上下文压缩（长期不活跃 → 发消息前先压完再投递）。
      // 必须在 runSendAndAwait（真正 sendMessage）之前：compact 默认 steer 会唤醒
      // 会话，若与消息同时进队列，消息不会等压缩，本轮仍跑旧上下文。
      // fail-open：判定/压缩/等待的任何失败都只记日志，绝不阻断本轮。
      await this.maybeCompactBeforeSend(payload, opencodeSessionId);

      const ctx: Record<string, string | undefined> = {
        taskId: payload.taskId,
        agentId: payload.agentId,
        channelId: payload.channelId,
        sessionId: opencodeSessionId,
        // 用量口径模型标识：随 ctx 扩散进事件体（server usage 落库按 task.completed 的
        // model 归集）。此处只是**完成前**能知道的显式配置口径（流式事件用），必填 string；
        // task.completed 会用 resolveUsageModelKey 覆盖为零配置环境的 serve 实际模型。
        model: usageModelKey(payload.model),
      };
      // 后台 shell 跟踪器记住本轮上下文（后台 shell 完成事件可能在轮次结束后到达）。
      this.backgroundShells.registerSessionContext(opencodeSessionId, ctx);
      // 对账一次运行中的后台 shell：worker 重启/事件断线期间已存在的后台任务在此补齐。
      void this.backgroundShells.syncSession(opencodeSessionId).catch(() => {});
      await this.sender.send(WORKER_EVENT_TYPES.SESSION_UPDATED, {
        ...ctx,
        status: 'running',
      });
      // 成功路径主动上报 loading（对齐失败路径 agent.status 形状）——模型长思考/长工具调用
      // 时 60s 内可能无 delta（首字未产出），server 端 dispatch 后若无任何事件回流会误判
      // 「agent 无响应」。本事件经 ingress handleAgentStatus → sessionActivityCallbacks →
      // dispatcher handleSessionActivity → clearPendingWatchdogBySession：立即清除首字
      // watchdog + 刷新空闲计时，防止首字延迟造成的误报。phase=thinking 对齐前端 loading
      // 展示（dispatch 侧 loading 两阶段：thinking→operating）。
      await this.sender.send(WORKER_EVENT_TYPES.AGENT_STATUS, {
        taskId: payload.taskId,
        agentId: payload.agentId,
        sessionId: opencodeSessionId,
        channelId: payload.channelId,
        status: 'loading',
        phase: 'thinking',
      });

      // 终态闸门：事件路（durable 的 session.execution.*）与轮询路（消息终态）**共用**
      // 这一个判定出口——两条路都到得了时，只允许发一次终态事件。
      let result: CompletionResult;
      try {
        result = await this.runSendAndAwait(payload, opencodeSessionId, ctx, gate);
      } catch (err) {
        if (payload.sessionId && this.isSessionNotFound(err)) {
          // 复用会话失效（serve 重启/容器重建后旧会话 404）→ 自动 createSession 新建
          // 会话并重试一次；新建也失败 → 外层 error 收敛。
          this.logger.warn(`[exec] 复用会话 ${opencodeSessionId} 会话不存在（HTTP 404），新建会话重试一次`);
          // P6：把 vteam 的 agent 身份作为 **preset** 传入（多角色共享运行时）
        // P6：把 agent 身份 + **完整角色提示词** 一起交给驱动 →
        // 会作为该会话专属 preset 的 persona 注册（多角色共享运行时、零重启）
        opencodeSessionId = await this.driver.createSession(
          payload.model,
          payload.agent,
          payload.system,
        );
          this.recordSessionCreated();
          // metric：旧键迁移到新建的真实 opencode 会话 id（仍保持 1 个去重活跃会话）。
          trackInstanceRekey(sessionKey, opencodeSessionId);
          sessionKey = opencodeSessionId;
          ctx.sessionId = opencodeSessionId;
          // 新会话 = 新的一轮：终态闸门重置（旧会话的事件证据不带过来）
          gate = new RunTerminalGate();
          result = await this.runSendAndAwait(payload, opencodeSessionId, ctx, gate);
        } else {
          throw err;
        }
      }

      this.logger.info('[exec] sendAndAwait 返回，进入终态判定');
      // 终态判定（唯一出口）：事件证据优先于轮询证据。
      const verdict = gate.settle() ?? { verdict: 'succeeded' as const };
      this.logger.info('[exec] 终态判定=' + String(verdict.verdict));
      if (verdict.verdict !== 'succeeded') {
        // durable 事件判定本轮失败/中断 → 不发 task.completed，改发错误状态
        this.logger.warn(
          `[exec] 事件路判定本轮${verdict.verdict === 'interrupted' ? '被中断' : '失败'}（session=${opencodeSessionId}）：${verdict.error ?? '-'}`,
        );
        await this.sender.send(WORKER_EVENT_TYPES.AGENT_STATUS, {
          ...ctx,
          status: 'error',
          error: verdict.error ?? '执行失败',
        });
        await this.sender.send(WORKER_EVENT_TYPES.SESSION_UPDATED, {
          ...ctx,
          status: 'failed',
        });
        recordTurnOutcome(verdict.verdict === 'interrupted' ? 'cancelled' : 'error');
        return;
      }

      terminalEmitted = true;
      await this.sender.send(WORKER_EVENT_TYPES.SESSION_UPDATED, {
        ...ctx,
        status: 'idle',
      });
      // P2/P3：doc/file 产出物文件内容上送（server 端落盘 uploads 生成可访问 URL）
      const artifacts = await collectFileArtifacts(result.text, payload.directory);
      // 用量口径模型：覆盖 ctx.model（仅显式配置口径）——零配置环境改用 serve 回报的
      // 实际模型（取值链见 resolveUsageModelKey）。放在 ...ctx 之后，避免被 ctx 覆盖。
      const modelKey = resolveUsageModelKey(payload.model, result.model);
      await this.sender.send(WORKER_EVENT_TYPES.TASK_COMPLETED, {
        ...ctx,
        model: modelKey,
        text: result.text,
        // part id 与事件路/轮询路统一（server 侧按 id 合并）
        parts: normalizeV2ContentIdList(result.parts ?? []),
        ...(result.tokens !== undefined ? { tokens: result.tokens } : {}),
        ...(result.cost !== undefined ? { cost: result.cost } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      });
      recordTurnOutcome('ok');
      this.logger.info(
        `[exec] 执行完成 session=${opencodeSessionId} taskId=${payload.taskId ?? '-'} model=${modelKey} (config=${describeModel(payload.model)} serve=${describeModel(result.model)}) text=${result.text.length} chars`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[exec] 执行失败 session=${opencodeSessionId}: ${message}`);
      // 终态判定（唯一出口）：**先问后记**——闸门的 peek() 返回「事件证据 ?? 轮询证据」，
      // 先把自己的失败证据记进去，闸门就再也分不出「事件路还没说话」与「事件路说了成功」
      // （宽限期内迟到的失败会被吞掉：失败被当成成功）。故：先读判定，再记自己的证据。
      // 读到的判定若说成功（事件证据说本轮成功、轮询路超时/失败），以终态证据为准 →
      // 补发 task.completed（正文取一次消息快照）。
      const gateVerdict = gate.peek();
      gate.notePolling({ verdict: 'failed', error: message });
      if (gateVerdict?.verdict === 'succeeded' && !terminalEmitted) {
        this.logger.warn(
          `[exec] 执行失败但终态证据判定成功，按终态证据补发 task.completed（session=${opencodeSessionId}）: ${message}`,
        );
        const messages = await this.safeGetMessages(opencodeSessionId);
        await this.sender.send(WORKER_EVENT_TYPES.TASK_COMPLETED, {
          taskId: payload.taskId,
          agentId: payload.agentId,
          sessionId: opencodeSessionId,
          channelId: payload.channelId,
          model: resolveUsageModelKey(payload.model, undefined),
          text: assembleAssistantText(messages),
          parts: normalizeV2ContentIdList(
            messages
              .filter((m) => m.info?.role === 'assistant')
              .flatMap((m) => m.parts ?? []),
          ),
        });
        await this.sender.send(WORKER_EVENT_TYPES.SESSION_UPDATED, {
          taskId: payload.taskId,
          agentId: payload.agentId,
          sessionId: opencodeSessionId,
          channelId: payload.channelId,
          status: 'idle',
        });
        recordTurnOutcome('ok');
        return;
      }
      recordTurnOutcome(classifyWorkerTurnOutcome(err, message));
      await this.sender.send(WORKER_EVENT_TYPES.AGENT_STATUS, {
        taskId: payload.taskId,
        agentId: payload.agentId,
        sessionId: opencodeSessionId,
        channelId: payload.channelId,
        status: 'error',
        // 失败文案：终态证据里带上游错误详情就用它（事件证据更全：带 HTTP 码/响应体），
        // 没有才用异常文案（超时等本地判定）。
        error:
          (gateVerdict?.verdict === 'failed' ? gateVerdict.error : undefined) ??
          (err instanceof CompletionTimeoutError ? `执行失败：${message}` : message),
      });
      await this.sender.send(WORKER_EVENT_TYPES.SESSION_UPDATED, {
        taskId: payload.taskId,
        agentId: payload.agentId,
        sessionId: opencodeSessionId,
        channelId: payload.channelId,
        status: 'failed',
      });
    } finally {
      trackInstanceEnd(sessionKey);
      // 防空转真值注销（两键都清：请求 id 与最终创建的 id）
      if (opencodeSessionId !== '') this.activeExecutions.delete(opencodeSessionId);
      this.activeExecutions.delete(sessionKey);
    }
  }

  /** 读会话消息快照（失败不抛：返回空列表）——终态兜底补发正文时用。 */
  private async safeGetMessages(sessionID: string): Promise<DriverMessage[]> {
    try {
      return await this.driver.getMessages(sessionID);
    } catch (err) {
      this.logger.warn(
        `[exec] 读取会话消息快照失败（session=${sessionID}）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /** 会话失效判定：DriverRequestError 且 HTTP 404（serve 重启后旧 ses_ 会话不存在）。 */
  private isSessionNotFound(err: unknown): boolean {
    return err instanceof DriverRequestError && err.status === 404;
  }

  /**
   * 附件下载落盘 + parts 组装（多附件 UX-10：图片进视觉上下文，其余交模型自行处理）。
   *
   * - **全部附件**都下载到 `<directory>/attachments/`（文件名清洗保留扩展名、防穿越）；
   * - 图片（mime=image/*）→ serve 可读的本地 file part（opencode 视觉链路，与引入前一致）；
   * - 非图片（zip/pdf/docx/…）→ **只加 notes 文本**：绝对路径 + 工作目录相对路径 +
   *   扩展名 + 大小 + 处理建议，由模型自行决定读取/解压/解析；
   * - 失败/超限/非法引用同样如实注记（不静默丢文件，模型据此告知用户）；
   * - 大小上限 MAX_ATTACHMENT_BYTES（20MB，与 server uploads 对齐）。
   *
   * 安全：只接受 /uploads/ 相对路径（按 serverBaseUrl 拼接）或与 serverBaseUrl
   * 同源的 http(s) URL；file:// 等本地路径、异源 URL 一律拒绝并记 warn。
   */
  private async prepareAttachmentParts(
    payload: ExecuteRequestPayload,
  ): Promise<{ fileParts: unknown[]; notes: string[] }> {
    const fileParts: unknown[] = [];
    const notes: string[] = [];
    const list = Array.isArray(payload.attachments) ? payload.attachments : [];
    if (list.length === 0) return { fileParts, notes };
    const directory = payload.directory?.trim();
    if (!directory) {
      notes.push('（附件未能送达：缺少执行目录，请如实告知用户重新发送）');
      return { fileParts, notes };
    }
    const baseOrigin = this.serverBaseUrl
      ? this.originOf(this.serverBaseUrl)
      : null;
    const destDir = path.join(directory, 'attachments');
    let dirReady = false;
    // 同请求内同名附件不互相覆盖（追加 -2/-3 且保留扩展名）
    const usedNames = new Set<string>();
    let index = 0;
    for (const att of list) {
      index += 1;
      const label = att?.filename?.trim() || `附件${index}`;
      const target = this.resolveAttachmentUrl(att?.url);
      if (!target) {
        this.logger.warn(`[exec] 附件跳过（非法引用）: ${att?.url ?? '-'}`);
        notes.push(`（附件 ${label} 未能送达：引用非法，请如实告知用户重新发送）`);
        continue;
      }
      if (baseOrigin && this.originOf(target) !== baseOrigin) {
        this.logger.warn(`[exec] 附件跳过（异源 URL）: ${target}`);
        notes.push(
          `（附件 ${label} 未能送达：来源不可信，请如实告知用户重新发送）`,
        );
        continue;
      }
      const mime = this.inferAttachmentMime(att?.mime, target);
      const ext = this.attachmentExtOf(att?.filename, mime, target);
      try {
        if (!dirReady) {
          await fsp.mkdir(destDir, { recursive: true });
          dirReady = true;
        }
        const buf = await this.downloadAttachment(target);
        if (buf === null) {
          notes.push(
            `（附件 ${label} 未能送达：超过 ${MAX_ATTACHMENT_BYTES} bytes 上限，请如实告知用户压缩后重发）`,
          );
          continue;
        }
        const safeName = this.uniqueAttachmentName(
          this.sanitizeAttachmentName(att?.filename, ext, index),
          usedNames,
        );
        const dest = path.join(destDir, safeName);
        await fsp.writeFile(dest, buf);
        if (mime.startsWith('image/')) {
          // 图片：保留 file part（opencode 视觉链路），与引入前行为一致
          fileParts.push({
            type: 'file',
            mime,
            filename: safeName,
            url: `file://${dest}`,
          });
          this.logger.info(`[exec] 图片附件落盘 ${dest} (${buf.length} bytes)`);
        } else {
          // 非图片：落盘 + notes 指引（绝对/相对路径、扩展名、大小、建议），由模型自行处理
          notes.push(
            `（附件文件 ${label} 已下载到执行目录：绝对路径 ${dest}；` +
              `相对工作目录路径 attachments/${safeName}；` +
              `扩展名 ${ext ? `.${ext}` : '(无)'}；大小 ${buf.length} bytes。` +
              `请用可用工具读取/解压/解析（如 zip 用 unzip 解压、pdf 用可用文本提取工具），` +
              `自行决定处理方式；无法处理时如实告知用户）`,
          );
          this.logger.info(`[exec] 文件附件落盘 ${dest} (${buf.length} bytes)`);
        }
      } catch (err) {
        this.logger.warn(
          `[exec] 附件下载失败 ${target}: ${err instanceof Error ? err.message : String(err)}`,
        );
        notes.push(`（附件 ${label} 未能送达：下载失败，请如实告知用户重新发送）`);
      }
    }
    return { fileParts, notes };
  }

  /** 附件引用归一为可下载的 http(s) URL；非法（file:// 等/异形）返回 null。 */
  private resolveAttachmentUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const ref = raw.trim();
    if (!ref || ref.startsWith('file:') || ref.startsWith('data:')) return null;
    if (ref.startsWith('/uploads/')) {
      if (!this.serverBaseUrl) return null;
      return `${this.serverBaseUrl}${ref}`;
    }
    if (/^https?:\/\//i.test(ref)) return ref;
    return null;
  }

  private originOf(url: string): string | null {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }

  /**
   * 附件 MIME：显式 `image/*` 或图片扩展名 → image/*（进视觉链路）；
   * 其余一律 application/octet-stream（控制面不预设类型白名单，能否解析交给模型）。
   */
  private inferAttachmentMime(mime: unknown, url: string): string {
    if (typeof mime === 'string') {
      const normalized = mime.trim().toLowerCase();
      if (normalized.startsWith('image/')) return normalized;
    }
    const imageMime = IMAGE_MIME_BY_EXT[this.extOfUrl(url)];
    if (imageMime) return imageMime;
    return 'application/octet-stream';
  }

  /** 取附件扩展名：原始文件名优先，其次 URL 路径；图片按 MIME 兜底，其余 `bin`。 */
  private attachmentExtOf(name: unknown, mime: string, url: string): string {
    const fromName = typeof name === 'string' ? path.basename(name.trim()) : '';
    for (const candidate of [fromName, this.extOfUrl(url)]) {
      const ext = candidate.split('.').pop()?.toLowerCase() ?? '';
      if (candidate.includes('.') && /^[a-z0-9]{1,10}$/.test(ext)) return ext;
    }
    if (mime === 'image/png') return 'png';
    if (mime === 'image/gif') return 'gif';
    if (mime === 'image/webp') return 'webp';
    if (mime.startsWith('image/')) return 'jpg';
    return 'bin';
  }

  /** URL 路径的小写扩展名（忽略 query/hash；无扩展名 → 空串）。 */
  private extOfUrl(url: string): string {
    const base = url.split('?')[0].split('#')[0].split('/').pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  /**
   * 落盘文件名清洗：`basename` 防路径穿越 + **保留中文等 Unicode 可读字符** + 保留扩展名
   * （无扩展名补 fallbackExt）。全点文件名（`..`/`.`）会指向目录，一律挡回兜底名。
   *
   * 为什么不只留 `[a-zA-Z0-9._-]`：用户上传的文件名多为中文，全替换成下划线后
   * prompt 里的「相对路径 attachments/____.docx」对模型和人都不可读；改成只剔除
   * 路径分隔符/控制字符/文件系统保留字符（`\0`、`/`、`:`、`*`、`?`、`"`、`<`、`>`、`|`），
   * 其余（中文/空格/括号等）原样保留。`path.basename` 已先做目录剥离 + 防穿越。
   */
  private sanitizeAttachmentName(
    name: unknown,
    fallbackExt: string,
    index: number,
  ): string {
    const fallback = `attachment-${index}.${fallbackExt}`;
    const raw =
      typeof name === 'string' && name.trim()
        ? path.basename(name.trim())
        : fallback;
    const safe = raw
      // 控制字符（含 \0 / 换行）直接剔除
      .replace(/[\u0000-\u001f\u007f]/g, '')
      // 文件系统/路径保留字符替换为下划线
      .replace(/[\\/:*?"<>|]/g, '_')
      // 连续空白压缩为单空格，首尾空白去掉
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100);
    if (!safe || /^\.+$/.test(safe)) return fallback;
    return safe.includes('.') ? safe : `${safe}.${fallbackExt}`;
  }

  /** 同请求内同名附件去重：`a.zip` → `a-2.zip`（保留扩展名，避免互相覆盖）。 */
  private uniqueAttachmentName(name: string, used: Set<string>): string {
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let seq = 2;
    let candidate = `${stem}-${seq}${ext}`;
    while (used.has(candidate)) {
      seq += 1;
      candidate = `${stem}-${seq}${ext}`;
    }
    used.add(candidate);
    return candidate;
  }

  /** 下载附件（上限 MAX_ATTACHMENT_BYTES，超限返回 null；60s 超时抛错）。 */
  private async downloadAttachment(url: string): Promise<Buffer | null> {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ATTACHMENT_BYTES) return null;
    return buf;
  }

  /**
   * 发消息前的「长期不活跃 → 主动压缩」编排（fail-open：任何失败都不阻断本轮）。
   *
   * 触发条件（三个同时满足才压）：
   *   ① 会话不活跃 ≥ idleDays（用 contextInfo.lastActivityAt，毫秒 → 天）；
   *   ② 当前上下文 ≥ minContextTokens（用 contextInfo.tokenEstimate）；
   *   ③ 驱动实现 compactSession 能力（dsh 无该能力 → 跳过）。
   *
   * 时序（关键）：`compactSession` 默认 steer **会唤醒会话**——先建立
   * `/api/event` 压缩终态观察器，再发 compact，等真实 ended/failed 信号才投递用户消息。
   * 等待上限 `awaitMs`，超时放弃压缩、照常投递（fail-open）。
   *
   * 为什么不再轮询 `getMessages` 的 lastActivityAt：compaction 消息被 mapMessage
   * 丢弃、`session.compaction.*` 被 event-map 丢弃，lastActivityAt 永远不前进 ⇒
   * 实测每次都吃满 120s 才放行；opencode 39ms 就报 "Nothing to compact yet" 也看不到。
   * 现在直接消费原始事件的 ended/failed，失败原因随相位上送 UI。
   */
  private async maybeCompactBeforeSend(
    payload: ExecuteRequestPayload,
    sessionID: string,
  ): Promise<void> {
    const cfg = payload.compactIfStale;
    if (!cfg || cfg.idleDays <= 0) {
      return;
    }
    const compactable = this.driver as unknown as {
      compactSession?: (sid: string, delivery?: 'steer' | 'queue') => Promise<void>;
      beginCompactionWatch?: (
        sid: string,
        sinceMs: number,
      ) => {
        wait(timeoutMs: number): Promise<{
          status: 'ended' | 'failed' | 'timeout' | 'cancelled';
          reason?: string;
        }>;
        cancel(): void;
      };
      getContextInfo?: (sid: string) => Promise<{
        tokenEstimate: number | null;
        lastActivityAt: number | null;
      }>;
    };
    if (typeof compactable.compactSession !== 'function') {
      return; // dsh / 旧驱动：能力位缺省 false
    }

    // 判定：上下文大小 + 不活跃天数
    let shouldCompact = false;
    try {
      const info = await compactable.getContextInfo?.(sessionID);
      if (!info) {
        return;
      }
      const idleMs = cfg.idleDays * 24 * 60 * 60 * 1000;
      const stale =
        info.lastActivityAt !== null &&
        Date.now() - info.lastActivityAt >= idleMs;
      const big =
        info.tokenEstimate !== null &&
        info.tokenEstimate >= cfg.minContextTokens;
      shouldCompact = stale && big;
      if (!shouldCompact) {
        this.logger.info(
          `[compact] 跳过 session=${sessionID}（idle=${stale} big=${big} tokens=${info.tokenEstimate ?? '-'}）`,
        );
        return;
      }
    } catch (err) {
      this.logger.warn(
        `[compact] 上下文判定失败，跳过压缩 session=${sessionID}: ${(err as Error).message}`,
      );
      return;
    }

    // 执行压缩 + 等待落完（fail-open：任何失败都照常投递）
    // 事件上送也是 best-effort：sender.send 自身不抛，这里再包一层确保
    // 任何意外都不影响「压缩/发消息」主链路。
    const notify = (phase: 'start' | 'done' | 'timeout' | 'failed', extra: Record<string, unknown> = {}) => {
      void this.sender
        .send(WORKER_EVENT_TYPES.SESSION_COMPACT, {
          sessionId: sessionID,
          taskId: payload.taskId,
          channelId: payload.channelId,
          agentId: payload.agentId,
          phase,
          ...extra,
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `[compact] 事件上送失败 phase=${phase} session=${sessionID}: ${(err as Error).message}`,
          ),
        );
    };
    let tokensBefore: number | null = null;
    // 观察器必须在 compact 之前建立：实测 opencode 39ms 就能返回 failed，
    // 先发再订阅会漏掉真实结果，又退回"假超时"。
    const watcher = compactable.beginCompactionWatch?.(
      sessionID,
      Date.now(),
    );
    try {
      tokensBefore =
        (await compactable.getContextInfo?.(sessionID))?.tokenEstimate ?? null;
      this.logger.info(
        `[compact] 开始 session=${sessionID} tokensBefore=${tokensBefore ?? '-'} idleDays=${cfg.idleDays} minTokens=${cfg.minContextTokens}`,
      );
      notify('start', { tokensBefore });
      await compactable.compactSession(sessionID, 'steer');
      const waited = watcher
        ? await watcher.wait(Math.max(0, cfg.awaitMs))
        : { status: 'timeout' as const };
      const tokensAfter =
        (await compactable.getContextInfo?.(sessionID))?.tokenEstimate ?? null;
      if (waited.status === 'ended') {
        this.logger.info(
          `[compact] session=${sessionID} 压缩完成 tokensBefore=${tokensBefore ?? '-'} tokensAfter=${tokensAfter ?? '-'}`,
        );
        notify('done', { tokensBefore, tokensAfter });
      } else if (waited.status === 'failed') {
        this.logger.warn(
          `[compact] session=${sessionID} opencode 压缩失败: ${waited.reason ?? '-'}`,
        );
        notify('failed', { tokensBefore, error: waited.reason ?? 'opencode 压缩失败' });
      } else {
        this.logger.warn(
          `[compact] session=${sessionID} 压缩等待${waited.status === 'cancelled' ? '取消' : '超时'}（照常投递）`,
        );
        notify('timeout', { tokensBefore, tokensAfter });
      }
    } catch (err) {
      this.logger.warn(
        `[compact] 压缩失败，照常投递 session=${sessionID}: ${(err as Error).message}`,
      );
      notify('failed', { tokensBefore, error: (err as Error).message });
    } finally {
      watcher?.cancel();
    }
  }

  /** sendAndAwait 封装：sendMessage → awaitCompletion（onPoll 增量上送 delta + pending 检测）。 */
  private async runSendAndAwait(
    payload: ExecuteRequestPayload,
    sessionID: string,
    ctx: Record<string, string | undefined>,
    gate: RunTerminalGate,
  ): Promise<CompletionResult> {
    const tracker = new MessageDeltaTracker();
    const awaitStartedAt = Date.now();
    let firstTokenObserved = false;
    const observeFirstToken = (): void => {
      if (firstTokenObserved) return;
      firstTokenObserved = true;
      try {
        this.runtimeMetrics?.onFirstToken?.(Date.now() - awaitStartedAt);
      } catch {
        // 指标回调失败不影响执行主链
      }
    };
    this.rememberSession(sessionID);
    // 每次任务独立 pending 检测器（去重集 + 防重入按任务隔离，任务结束即释放——
    // 实例级标志会跨任务残留 true，导致后续任务检测全部跳过）。
    const detector = new PendingQuestionDetector(this.driver, this.sender, this.logger);
    // 多附件：全部附件先落盘——图片以 file part 并入视觉链路，非图片只进 notes
    // （失败/超限/非法同样注记进 prompt，模型如实告知用户）。
    const { fileParts, notes } = await this.prepareAttachmentParts(payload);
    const parts: unknown[] = [
      ...normalizeParts(payload.prompt),
      ...fileParts,
      ...(notes.length > 0 ? [{ type: 'text', text: notes.join('\n') }] : []),
    ];
    // delta 上送串行链（按任务隔离）：onPoll 每 pollMs 触发一次，sendDelta 含网络投递，
    // 直接并发 fire 会让同一任务的快照乱序/并发抵达 server（eventId seq 也随之乱序）。
    // 提取增量（extractNewParts）仍在 onPoll 内**同步**完成，保证去重时序与现状一致；
    // 只有「上送」排进串行链。发送失败仅记日志，不阻断链与主流程。
    let deltaChain: Promise<void> = Promise.resolve();
    /**
     * 首字证据登记（两条出队路径共用）。
     *
     * 为什么要记日志：dsh 这条路上「首字」原先**永远判不到**（驱动镜像在 turn/end 前
     * 恒为空），导致任何长于 firstTokenTimeoutMs 的回合都被误判「模型无任何输出」。
     * 修好后这一行每个回合只打一次，是「探活真的认到输出了」的最直接证据，
     * 排障时不必再靠猜。
     */
    let firstTokenLogged = false;
    const noteFirstToken = (parts: DriverContent[]): void => {
      gate.noteOutput(parts);
      if (!firstTokenLogged && gate.firstToken()) {
        firstTokenLogged = true;
        observeFirstToken();
        this.logger.info('[exec] 首字已确认（探活已认到模型输出）session=' + sessionID);
      }
    };

    const enqueueDelta = (messages: DriverMessage[]): number => {
      const fresh = tracker.extractNewParts(messages);
      if (fresh.length === 0) {
        return 0;
      }
      // 首字证据（**轮询路**）：dsh 驱动的 getMessages() 在 turn/end 前恒为空，
      // 只靠 prompt-await 的 hasFirstToken(collected) 永远判不到首字 ⇒ 长回合被误杀。
      noteFirstToken(fresh);
      deltaChain = deltaChain
        .then(() => this.sendDelta(ctx, fresh))
        .catch((err: unknown) => {
          this.logger.warn(`message.part.delta 上送失败（不影响主流程）: ${String(err)}`);
        });
      return fresh.length;
    };
    // SSE 实时路（serve GET /api/event 订阅）：part 事件零阈值、零轮询延迟直接上送，
    // 并经 tracker.admitSsePart 单调准入（推进才发、更新共享基准）——轮询快照对同一
    // part 的比较以该基准为底线，旧/更短快照被压制，双路不会互相回覆盖。全局总线
    // 事件按 sessionID 过滤后才入链（其它会话的事件直接丢弃）。
    const enqueueParts = (freshParts: DriverContent[], upstream?: UpstreamEventIdentity): void => {
      // 单调准入：SSE 重连/晚于轮询建立时，增量合成的 part 文本可能**短于**轮询路
      // 已上送的全文——admitSsePart 对同 part.id 拒绝回退快照且不降低基准（见 tracker）。
      // 首字证据（**事件路**）：准入前先记，被准入守卫过滤掉的帧也算「模型有输出」——
      // 它证明模型在吐 token，只是文本没推进（重复/回退快照）。
      noteFirstToken(freshParts);
      const admitted = freshParts.filter((p) => tracker.admitSsePart(p, 'delta'));
      if (admitted.length === 0) {
        return;
      }
      deltaChain = deltaChain
        .then(() => this.sendDelta(ctx, admitted, upstream))
        .catch((err: unknown) => {
          this.logger.warn(`message.part.delta（SSE）上送失败（不影响主流程）: ${String(err)}`);
        });
    };
    // SSE 路开关：默认开（VTEAM_SSE_FORWARD=0/false 关，退回纯轮询兜底路）。
    const sseEnabled = !/^(0|false|no)$/i.test(process.env.VTEAM_SSE_FORWARD ?? '');
    // 事件路可用性（T14 终态协调）：驱动有 baseUrl ⇒ 走 v2 事件总线（`/api/event`）。
    // T18：v1 驱动已删除 ⇒ 不再有「没有事件总线」的驱动实现；判据只剩「驱动是否已注入
    // baseUrl」（未注入 = serve 尚未就绪或注入的是无事件路的自定义实现）。
    //
    // P3：具备 `EngineEventChannel` 的驱动（dsh）**走引擎自己的事件订阅**——
    // exec-server 不再知道"引擎怎么订阅"，只消费归一后的语义事件。
    // 这是把 SSE 直连（下方约 300 行 v2 专有逻辑）收口到驱动接缝的落点。
    const eventChannelAvailable = sseEnabled && hasEventChannel(this.driver);
    const eventPathAvailable = sseEnabled && Boolean(this.driver.baseUrl);
    // 流式内容累积器（把 v2 的增量事件累积成「当前全文」part）：断线重连时**必须清空**
    // ——v2 /api/event 是 volatile 实时总线（不重放历史帧），续用旧缓冲会拼出一段
    // 从未存在过的正文。
    const accumulator = new V2StreamAccumulator();
    // 事件归属闸门（按任务隔离）：只承认「用户 prompt 入队之后启动的执行」的终态。
    // 同一会话首次下发前的 move 也是一个独立执行，它的 succeeded 不是本轮结束——
    // 不挡会把运行提前收口，导致权限/问题事件永远不上送（见 V2RunEventScope）。
    const runScope = new V2RunEventScope();
    let sseStream: ServeEventStream | null = null;
    if (sseEnabled && this.driver.baseUrl) {
      sseStream = new ServeEventStream({
        baseUrl: this.driver.baseUrl,
        serverPassword: this.driver.authPassword,
        logger: this.logger,
        onEvent: (frame) => {
          this.handleV2Event(frame, sessionID, ctx, accumulator, gate, enqueueParts, detector, runScope);
        },
        onMalformed: (info) => {
          this.logger.warn(
            `[sse-forward] 事件帧解析失败（累计 ${info.count} 次，该帧丢弃、不中断流）: ${info.reason}`,
          );
        },
        onOpen: () => {
          // 连接成活（首帧 server.connected 或心跳）。**刻意不 reset 去重基准**：
          // /api/event 不重放历史帧，若清空基准，重连后的首个增量（仅含连接后的片段）
          // 会被当成新快照上送并覆盖轮询已发全文 → 渲染回退。保留基准后，
          // admitSsePart 的单调准入会丢弃这些更短/非推进的片段；轮询路持续以全量
          // 快照兜底，不丢内容。
          this.logger.info(`[sse-forward] serve /api/event 已订阅（session=${sessionID}）`);
        },
        onClose: (reason, info) => {
          // v2 /api/event 是 **volatile 契约**：慢消费者会 overflow 断流、断线期间的事件
          // 会丢。⇒ 与「serve 进程退出」是**两类不同的故障**，日志必须能分辨：
          // - 一帧都没收到就断 = serve 不可达（进程退出/重启）；
          // - 收到过帧再断 = 事件流中断（慢消费者 overflow 或对端断开）。
          const kind =
            info.frames === 0
              ? 'serve 不可达（进程退出/重启）'
              : '事件流中断（volatile 契约：慢消费者 overflow / 对端断开）';
          this.logger.warn(
            `[sse-forward] serve /api/event 断开（${reason}，本连接收到 ${info.frames} 帧）：${kind}；` +
              '将退避重连，重连后从驱动轮询重同步状态',
          );
        },
        onReconnect: async (info) => {
          // ① 清空增量缓冲：/api/event 不重放历史帧，跨连接续用旧缓冲会拼出从未存在过的正文
          accumulator.clear();
          this.logger.warn(
            `[sse-forward] 事件流重连（第 ${info.attempt} 次）：已清空增量缓冲，开始状态重同步`,
          );
          // ② 状态重同步：断线期间的事件已丢（volatile 契约）→ 从驱动拉权威快照重建。
          //    权威状态只能靠轮询恢复（消息快照），不信任流。
          try {
            const messages = normalizeV2ContentIds(await this.driver.getMessages(sessionID));
            const resent = enqueueDelta(messages);
            this.logger.info(
              `[sse-forward] 重连后状态重同步完成（session=${sessionID}，补发 ${resent} 个 part）`,
            );
          } catch (err) {
            this.logger.warn(
              `[sse-forward] 重连后状态重同步失败（轮询兜底路继续跑）: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      });
      sseStream.start();
    }

    // P3：引擎自带事件通道（dsh）——与上面的 SSE 路**互斥**：具备该能力的驱动
    // 自己负责订阅与归一，exec-server 只消费语义事件。
    // 为什么互斥：dsh 的"事件流"是进程内 stdio（无 HTTP 端点），v2 的 SSE 拼接对它无效；
    // 而 v2 的 SSE 三件套（volatile 重连/accumulator 分帧/move 归属）是 v2 专有语义，
    // 搬进通用层只会把两者都做拧。收口点是"驱动吐出 vteam 语义"，不是"统一订阅方式"。
    let engineEvents: EngineEventSubscription | null = null;
    // 诊断日志：确认事件通道的分支选择（dsh 应走这里，opencode 走 SSE）
    this.logger.info(
      `[engine-events] 事件通道判定：sseEnabled=${sseEnabled} ` +
        `hasEventChannel=${hasEventChannel(this.driver)} ` +
        `driverCtor=${(this.driver as { constructor?: { name?: string } }).constructor?.name ?? '?'}`,
    );
    if (eventChannelAvailable) {
      engineEvents = this.driver.subscribeEvents(
        sessionID,
        (event: EngineEvent) => {
          this.handleEngineEvent(event, sessionID, ctx, gate, enqueueParts, detector, runScope);
        },
        (status: EngineStreamStatus) => {
          if (status.state === 'closed') {
            this.logger.warn(
              `[engine-events] 引擎事件流断开（${status.reason ?? '未知原因'}）：` +
                '轮询兜底路继续跑，状态以消息快照为准',
            );
          }
        },
      );
    }

    try {
      const result = await sendAndAwait(
        this.driver,
        sessionID,
        {
          model: payload.model ?? null,
          agent: payload.agent,
          parts,
          directory: payload.directory,
          system: payload.system,
          // T18/D7：常规下发的投递策略**显式**取 steer（v2 的默认投递策略本就是 steer，
          // 但不依赖默认——默认值一变，行为就静默漂移）。
          delivery: 'steer',
        },
        {
          errorPolicy: this.errorPolicy,
          ...(this.onAudit
            ? {
                onAudit: (event) => {
                  this.onAudit?.({
                    category: 'worker_error',
                    action: event.action,
                    severity: event.severity,
                    target: `session:${sessionID}`,
                    sessionId: sessionID,
                    summary: event.summary,
                    metadata: {
                      ...(event.metadata ?? {}),
                      sessionId: sessionID,
                      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
                      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
                      ...(ctx.channelId ? { channelId: ctx.channelId } : {}),
                    },
                  });
                },
              }
            : {}),
          firstTokenTimeoutMs: this.firstTokenTimeoutMs,
          totalTimeoutMs: this.totalTimeoutMs,
          pollMs: this.pollMs,
          serveErrorReader: this.serveErrorReader,
          serveLogReader: this.serveLogReader,
          // T17：serve 日志模型错误检测——匹配模型 API 错误关键词 + 结构化错误门（Rate limit/
          // Free usage 等不透传 message.info.error）；true=提前失败（abort + 抛错，
          // 错误文本经 CompletionTimeoutError 透传 agent.status error 事件）。结构化门
          // （level=ERROR / error.* 字段）杜绝正常 INFO 行误触发提前 abort。
          // T17-subagent：share subscriber 行是子 agent 域失败（主循环存活可自恢复），
          // 永不触发 abort——只认顶层致命（prompt_async failed / process error /
          // 本会话 stream error）。线上实测 08:18：一行子域 Model-not-found 秒杀
          // PM+architect 两个健康主 agent（step=6，group_post 在途）。
          // 含模型下架（ProviderModelNotFoundError / Model not found）：顶层命中即快速失败
          // （重试同一模型必然继续失败，空等首字超时无意义）；子域形态由 isServeFatalLine 排除。
          onServeError: (text) => isServeFatalLine(text),
          onPoll: (messages: DriverMessage[], _elapsedMs: number) => {
            // 长会话保活：轮询仍在跑说明执行未挂死，刷新 instance-tracker 活动时间，
            // 避免 >30min 的长 shell/工具等待被陈旧护栏清零（导致心跳 load=0 +
            // RestartCoordinator 误判无活跃会话而重启 serve 打断会话）。
            touchInstanceActivity();
            // 内容 id 归一：让**轮询路**与**事件路**产出同一个 part id（否则 server 侧按
            // id 合并时同一段正文会存成两个 part）。
            enqueueDelta(normalizeV2ContentIds(messages));
            // question/权限确认旁路检测：serve 侧 pending 时上送事件（不 abort，等用户）
            void detector.detect(ctx, sessionID);
          },
          // T14：把**本轮的终态闸门**交给语义层当事件信号——轮询路与事件路从此合流到
          // 同一个判定出口：① 轮询路判定前先问闸门（事件证据优先：事件路已判失败/中断时，
          // 轮询路不得宣告成功）；② 轮询路判定完成后把自己的证据记进闸门（一次性收口
          // settle() 仍由本层做，语义层不消耗它）。
          // ⚠️ 顺序不可颠倒：闸门的 peek() 返回「事件证据 ?? 轮询证据」，**先问后记**才能
          // 分清「事件路还没说话」与「事件路说了成功」——反了会把宽限期内迟到的失败吞掉
          // （失败被当成成功）。语义层内部已按「先问后记」实现（见 prompt-await）。
          // v1 回退路径（无事件路）⇒ 整块不传：轮询路不等待宽限期，行为零变化。
          // 审计日志通道始终注入（eventPath 关闭时 prompt-await 的 audit 日志也要能落地）
          logger: this.logger,
          ...(eventPathAvailable
            ? {
                eventSignal: gate,
                eventGraceMs: EVENT_GRACE_MS,
              }
            : {}),
        },
      );
      // 终态事件（session.updated idle / task.completed）由调用方在 runSendAndAwait 返回后
      // 上送——先排空 delta 链，保证所有流式快照严格早于终态事件抵达 server。
      await deltaChain;
      return result;
    } finally {
      // **失败路径也必须关流**：否则 SSE 客户端会对着已死/已弃用的 serve 无限退避重连
      // （挂住定时器 = 挂住进程）。
      sseStream?.close();
      engineEvents?.close();
      accumulator.clear();
    }
  }

  /**
   * 消费引擎语义事件（P3，dsh 事件通道的**唯一**接入点）。
   *
   * 与 `handleV2Event` 的关系：两者都是"引擎事件 → vteam 上送"，但前者消费**归一后的语义**
   * （`EngineEvent`：parts/terminal/trigger/notice），后者消费 v2 原始帧。
   * 这样新增引擎时只需实现 `EngineEventChannel`，exec-server 一行不改。
   *
   * 三条对齐既有 v2 路径的语义（不可省，否则会出现"有的引擎完成收口、有的不"）：
   * 1. **终态交给 `RunTerminalGate`**，不直接发送——与轮询路合流，避免双发完成事件；
   * 2. **delta 走 `enqueueParts`**（单调准入 + 串行链），保证与轮询快照不互相覆盖；
   * 3. **trigger 只触发拉取**（`detector.detect`），内容由检测器带自己的身份上送。
   */
  private handleEngineEvent(
    event: EngineEvent,
    sessionID: string,
    ctx: Record<string, string | undefined>,
    gate: RunTerminalGate,
    enqueueParts: (parts: DriverContent[], upstream?: UpstreamEventIdentity) => void,
    detector: PendingQuestionDetector,
    runScope: V2RunEventScope,
  ): void {
    // 本轮归属：DSH 无 v2 的 move/建会话基础设施执行概念，故简化为"始终允许终态"；
    // 保留 runScope 形参是为了 P3 后统一到 v2 路径时无需改调用点。
    void runScope;

    // DSH 的事件身份：epoch 前缀 + seq 合成稳定 eventId，供 server 跨 worker 重启去重。
    // `seq` 只在 durable 事件上存在（即 terminal/assistant 消息），无 seq 时不给身份
    // （轮询快照本就不带身份，server 按指纹去重）。
    let identity: UpstreamEventIdentity | undefined;
    if (event.identity?.eventId !== undefined) {
      identity = {
        eventId: event.identity.eventId,
        ...(event.identity.seq === undefined ? {} : { seq: event.identity.seq }),
        aggregateId: sessionID,
      };
    } else if (event.identity?.seq !== undefined) {
      identity = {
        eventId: `dsh-${sessionID}-${event.identity.seq}`,
        seq: event.identity.seq,
        aggregateId: sessionID,
      };
    }

    switch (event.kind) {
      case 'terminal': {
        if (event.terminal === undefined) return;
        gate.noteEvent(
          {
            verdict: event.terminal,
            ...(event.error === undefined ? {} : { error: event.error }),
          },
          identity,
        );
        return;
      }
      case 'parts': {
        const parts = event.parts ?? [];
        if (parts.length === 0) return;
        enqueueParts(parts, identity);
        return;
      }
      case 'trigger': {
        void detector.detect(ctx, sessionID);
        return;
      }
      case 'notice': {
        if (event.noticeType === undefined || event.noticePayload === undefined) return;
        // noticeType 由引擎实现按 vteam 协议枚举填写（WorkerEventType）。
        void this.sender.send(event.noticeType as WorkerEventType, {
          ...ctx,
          ...event.noticePayload,
          ...(identity === undefined ? {} : { upstream: identity }),
        });
        return;
      }
    }
  }

  /**
   * v2 事件 → vteam 事件的桥接（映射表见 `v2-event-map.ts`）。
   *
   * 四步：① 按会话过滤（/api/event 是全局总线）→ ② 本轮归属闸门（只认用户 prompt
   * 启动的执行）→ ③ 查映射表 → ④ 上送（附上游身份）。
   *
   * 终态事件（`session.execution.*`）**不在这里发送**——交给 `RunTerminalGate` 统一
   * 收口，否则事件路与消息轮询路会各发一次完成事件。
   */
  private handleV2Event(
    frame: V2EventFrame,
    sessionID: string,
    ctx: Record<string, string | undefined>,
    accumulator: V2StreamAccumulator,
    gate: RunTerminalGate,
    enqueueParts: (parts: DriverContent[], upstream?: UpstreamEventIdentity) => void,
    detector: PendingQuestionDetector,
    runScope: V2RunEventScope,
  ): void {
    // 后台 shell 生命周期：先交给进程级跟踪器（含启动持久事件流；轮次结束后由
    // 持久流继续收 ended）。`shell.created/exited/deleted` 是全局事件、无顶层
    // sessionID（会话归属在 Shell.Info.metadata.sessionID），必须在下方会话过滤前处理。
    if (
      frame.type === 'shell.created' ||
      frame.type === 'shell.exited' ||
      frame.type === 'shell.deleted' ||
      frame.type === 'session.shell.started' ||
      frame.type === 'session.shell.ended'
    ) {
      this.backgroundShells.handleFrame(frame);
    }
    // ① 全局总线过滤：只处理本任务会话的事件（无会话 id 的帧无法归属 → 丢弃）
    const frameSession = resolveV2SessionId(frame);
    if (frameSession === '' || frameSession !== sessionID) {
      return;
    }
    // ② 本轮归属：move/建会话等基础设施执行的终态不得结束本轮（见 V2RunEventScope）
    const scope = runScope.observe(frame);
    // ③ 映射（表驱动；未映射的事件 = 「已知未支持」清单里的条目，丢弃即可）
    const outcomes = mapV2Event(frame, { sessionId: sessionID, accumulator });
    if (outcomes.length === 0) {
      return;
    }
    const identity = deriveUpstreamIdentity(frame);
    for (const outcome of outcomes) {
      if (outcome.kind === 'trigger') {
        // ephemeral 触发器：只触发一次拉取（拉到的请求由 detector 上送，带自己的上游身份）
        void detector.detect(ctx, sessionID);
        continue;
      }
      if (outcome.terminal !== undefined) {
        if (!scope.allowTerminal) {
          // move（首次下发前切目录）/建会话等基础设施执行的成功不算本轮结束：
          // 放过去会立刻收口本轮（SSE 关闭 + 停止轮询），真正的 prompt 执行与
          // 其权限/问题请求就再也没人上报了。
          this.logger.info(
            `[sse-forward] 忽略本轮 prompt 之前的执行终态（session=${sessionID}，type=${frame.type}）：` +
              'move/建会话等基础设施执行，不代表本轮结束',
          );
          continue;
        }
        // 终态：交终态闸门（不直接发送）
        gate.noteEvent(
          {
            verdict: outcome.terminal,
            ...(typeof outcome.payload.error === 'string' ? { error: outcome.payload.error } : {}),
          },
          identity,
        );
        continue;
      }
      // ④ 上送（附上游身份 → server 可跨 worker 重启去重）
      if (outcome.type === WORKER_EVENT_TYPES.MESSAGE_PART_DELTA) {
        // 流式增量走串行链（与轮询路同一条链，保证顺序）
        const parts = outcome.payload.parts;
        enqueueParts(
          Array.isArray(parts) ? (parts as DriverContent[]) : [],
          identity,
        );
        continue;
      }
      void this.sender.send(outcome.type, {
        ...ctx,
        ...outcome.payload,
        upstream: identity,
      });
    }
  }

  /** onPoll 钩子的上送段：把已提取的增量 parts 作为 message.part.delta 事件发出
   *  （payload 形状不变：{ ...ctx, parts, status:'streaming' }）。
   *
   *  `upstream` 只在**事件路**有值（v2 事件的上游身份 → server 可跨 worker 重启去重）；
   *  轮询路的消息快照不是上游事件 → 不带身份。 */
  private async sendDelta(
    ctx: Record<string, string | undefined>,
    parts: DriverContent[],
    upstream?: UpstreamEventIdentity,
  ): Promise<void> {
    // ⚠️ 本方法是**全部流式的唯一出口**：轮询路（enqueueDelta）、v2 SSE 事件路与
    // dsh 引擎事件路（都经 enqueueParts）三条路径全部汇聚到这里。函数体被清空
    // 等于两个引擎同时失去流式（commit 8a82c61 曾误删，2026-11-03 恢复）。
    touchInstanceActivity();
    await this.sender.send(WORKER_EVENT_TYPES.MESSAGE_PART_DELTA, {
      ...ctx,
      parts,
      status: 'streaming',
      ...(upstream !== undefined ? { upstream } : {}),
    });
  }
}

/**
 * PendingQuestionDetector：单任务实例的 question/权限 pending 轮询检测器。
 *
 * 挂载在 awaitCompletion 的 onPoll（每 pollMs 一次）上作为旁路：serve 侧出现 pending
 * question/权限请求时上送 SESSION_QUESTION/SESSION_PERMISSION 事件（不 abort，serve 继续
 * 等用户回复）。设计要点：
 * - **按任务隔离**：runSendAndAwait 每次新建实例——去重集与防重入标志随任务生命周期，
 *   任务结束即释放。曾用 ExecServer 实例级标志，detect 中途任务结束会残留 true，
 *   导致后续任务检测全部跳过（E2E 实测根因）。
 * - 去重：同一 requestId/permissionId 只上送一次（每轮 poll 都调用，避免重复上报）。
 * - 检测失败吞错记日志（旁路不阻断 step-finish 主流程）。
 */
/**
 * 权限请求 → **可读标题**。
 *
 * 为什么需要（2026-11-12 用户反馈）：原先 `title: p.action` 直接把动作名当标题，
 * 企微/vteam 卡片上只显示一个 `external_directory`，既看不出**要访问什么**，
 * 也看不出**为什么**——用户根本没法判断该不该批。而真正有用的目标（如
 * `/tmp/*`）在 `resources` 里，此前只作为 `pattern` 字段透传、卡片没渲染。
 *
 * 输出形如：
 * - `访问目录 /tmp/*`（external_directory）
 * - `执行命令 rm -rf /data/tmp`（bash，resources 通常是命令）
 * - `编辑文件 src/app.ts`
 * - 无 resources 时退回动作名本身（不丢信息）。
 *
 * 保持纯函数、不依赖 driver，便于单测与渲染产物复用。
 */
export function describePermission(
  action: string,
  resources: readonly string[] = [],
): string {
  const ACTION_LABEL: Record<string, string> = {
    external_directory: '访问目录',
    bash: '执行命令',
    edit: '编辑文件',
    write: '写入文件',
    read: '读取文件',
    webfetch: '访问网页',
    websearch: '搜索网络',
    task: '派发子任务',
    skill: '调用技能',
  };
  const label = ACTION_LABEL[action] ?? action;
  const targets = resources
    .map((r) => String(r ?? '').trim())
    .filter((r) => r.length > 0);
  if (targets.length === 0) return label;
  const shown = targets.slice(0, 3).join(' , ');
  const more = targets.length > 3 ? ` 等 ${targets.length} 项` : '';
  return `${label} ${shown}${more}`;
}

class PendingQuestionDetector {
  /** 已上送去重集：`q:${requestId}` 或 `p:${permissionId}`。 */
  private readonly reported = new Set<string>();
  /** 检测中标志：防同任务内并发 poll 重叠检测（listQuestions/listPermissions 均为网络请求）。 */
  private detecting = false;

  constructor(
    private readonly driver: OpenCodeDriver,
    private readonly sender: EventSender,
    private readonly logger: Logger,
  ) {}

  async detect(ctx: Record<string, string | undefined>, sessionID: string): Promise<void> {
    if (this.detecting) {
      return;
    }
    this.detecting = true;
    try {
      const questions = await fetchPendingForms(this.driver, sessionID);
      for (const q of questions) {
        const key = `q:${q.id}`;
        if (this.reported.has(key)) {
          continue;
        }
        this.reported.add(key);
        await this.sender.send(WORKER_EVENT_TYPES.SESSION_QUESTION, {
          ...ctx,
          sessionId: sessionID,
          requestId: q.id,
          questions: q.questions,
          // 上游身份：拉取派生的事件没有自己的事件帧 → 用**上游对象 id**
          // （表单 id）作去重标识（一次触发可能拉出多个表单，用触发事件 id 会折叠成一条）
          upstream: { eventId: q.id },
        });
      }
      const permissions = await fetchPendingPermissions(this.driver, sessionID);
      for (const p of permissions) {
        const key = `p:${p.id}`;
        if (this.reported.has(key)) {
          continue;
        }
        this.reported.add(key);
        const resources = (p.resources ?? []).map((r) => String(r));
        await this.sender.send(WORKER_EVENT_TYPES.SESSION_PERMISSION, {
          ...ctx,
          sessionId: sessionID,
          permissionId: p.id,
          type: p.action,
          pattern: resources.length === 1 ? resources[0] : resources,
          // 可读标题（带目标）：卡片上直接能看懂「要访问/执行什么」，
          // 而不是只显示一个动作名（见 describePermission 注释）。
          title: describePermission(p.action, resources),
          upstream: { eventId: p.id },
        });
      }
    } catch (err) {
      this.logger.warn(
        `[exec] question/permission 检测失败（旁路跳过）: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.detecting = false;
    }
  }
}
