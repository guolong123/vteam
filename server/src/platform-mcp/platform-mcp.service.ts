import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import {
  CHANNEL_TYPE,
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
  SESSION_STATUS,
} from '../common/constants/event.constants';
import { IdGeneratorService } from '../common/id-generator';
import { WECOM_OPERATOR_TTL_MS } from '../message-channels/adapters/wecom-aibot.adapter';
import { roleKeyOf } from '../common/agent-role-label';
import { PrismaService } from '../prisma/prisma.service';
import {
  ExternalUserDirectoryItem,
  listTeamExternalUsers,
} from '../external-users/external-users.directory';
import { RealtimeService } from '../realtime/realtime.service';
import {
  DispatchExecutionKind,
  WorkerDispatcher,
} from '../chat/worker-dispatcher';
import {
  legacyAttachmentFields,
  normalizeMessageAttachments,
  type MessageAttachmentMeta,
} from '../chat/message-attachments';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { ARTIFACT_CATEGORIES } from '../artifacts/artifacts.constants';
import { FileStorageService } from '../uploads/uploads.service';
import { DEFAULT_TASK_WORK_DIR, taskDirOf } from '../tasks/work-dir.util';
import {
  SecretCommandResult,
  WorkerClient,
  WorkerUnavailableException,
} from '../workers/worker.client';
import { IssuesService } from '../issues/issues.service';
import { IssueStatus, IssueTransitionAction } from '../issues/issues.constants';
import {
  TASK_ERRORS,
  TaskTransitionAction,
} from '../common/constants/task.constants';
import { TasksService } from '../tasks/tasks.service';
import { TeamsService } from '../teams/teams.service';
import { GlobalNotifyService } from '../global-notify/global-notify.service';
import { FeedbackService } from '../feedback/feedback.service';
import { QuestionsService } from '../questions/questions.service';
import {
  AGENT_QUESTION_STATUS,
  SECRET_INPUT_BUDGET_MS,
} from '../questions/questions.constants';
import {
  MEMORY_ERRORS,
  MEMORY_LEVELS,
  MemoryArchiveStatus,
  MemoryLevel,
  MemorySaveStatus,
  MemoryUpdateStatus,
  computeMemoryContentHash,
} from '../memories/memory.constants';
import { sortMemoriesByImportance } from '../memories/memory-importance';
import {
  archiveMemoryRow,
  assertTeamScopedMemoryRow,
} from '../memories/memory-state';
import {
  NOTIFY_STAGE,
  NOTIFY_TYPE,
  PLATFORM_MCP_ERRORS,
  SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS,
  SECRET_COMMAND_DEFAULT_TIMEOUT_SEC,
  SECRET_COMMAND_DISPOSITION,
  SECRET_COMMAND_KEEPALIVE_MS,
  SECRET_COMMAND_MAX_STREAM_BYTES,
  SECRET_COMMAND_MAX_TIMEOUT_SEC,
  SECRET_COMMAND_REQUEST_SLACK_MS,
  SECRET_COMMAND_TIMEOUT_LAYER,
  type SecretCommandDisposition,
  type SecretCommandTimeoutLayer,
  secretCommandLayerTag,
  validateTsxPrototype,
} from './platform-mcp.constants';
import {
  NotificationChannelNotBoundError,
  NotificationChannelNotFoundError,
  NotificationDispatcherService,
} from '../notifications/notification-dispatcher.service';
import type {
  OutboundMessage,
  OutboundMessageKind,
} from '../notifications/notification-adapter';
import { SkillsService } from '../skills/skills.service';
import { GitReposService, GitRepoView } from '../git-repos/git-repos.service';
import { parseSkillMarkdown } from '../skills/skill-frontmatter.util';
import { ModuleRef } from '@nestjs/core';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import {
  McpCredentialsService,
  type CredentialAgentActor,
} from '../mcp-credentials/mcp-credentials.service';
import {
  containsTeamWideMention,
  isThrottleExemptKind,
  MentionThrottle,
  MentionThrottleDecision,
} from '../chat/mention-throttle';
import { MessageReceiptsService } from '../chat/message-receipts.service';
import { ExternalQuestionLedgerService } from '../chat/external-question-ledger.service';
import {
  getTenantContext,
  type TenantContext,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { SearchService } from '../search/search.service';
import {
  buildMessageReceiptDedupKey,
  MESSAGE_RECEIPT_KINDS,
  MESSAGE_RECEIPT_STATUSES,
} from '../chat/message-receipt.constants';
import { TriggerService } from '../timers/trigger.service';
import {
  TRIGGER_KIND,
  buildTriggerDedupKey,
} from '../common/constants/trigger.constants';
import {
  normalizeReceiptTimeoutMin,
  RECEIPT_NUDGE_KIND,
  RECEIPT_TIMEOUT_DEFAULT_MIN,
  ReceiptNudgePayload,
} from '../chat/receipt-nudge.handler';
import { HookService } from '../triggers/hook.service';
import {
  buildHookDedupKey,
  HOOK_KIND,
  HOOK_REPEAT_DEFAULT_TTL_MS,
  isHookKind,
} from '../triggers/hook.constants';

/**
 * 消息主键前缀：与 ChatService/WorkerDispatcher 共享 IdGeneratorService 的 'm' 计数
 * （15 篇 §2.2：m_<零填充序号>，数值序 == 字典序，兼作历史游标）。
 */
const MESSAGE_ID_PREFIX = 'm';
const CHANNEL_ID_PREFIX = 'c';

/**
 * notify_agent 内容幂等窗口（notify-dedup A2）：同发送者→同目标、
 * 归一化正文相同且落库时间在窗口内的既有行视为重复发送，直接复用其
 * messageId，不新建行。窗口与节流 pair 窗口同量级（60s），只防抖、
 * 不改变节流配额参数。
 */
const NOTIFY_DEDUP_WINDOW_MS = 60_000;
/** 幂等比对单次最多回溯行数（窗口内同对重复发送量极小，20 行足量）。 */
const NOTIFY_DEDUP_SCAN_LIMIT = 20;

/**
 * group_post 内容幂等窗口（fan-out 超时重发去重，04:40 incident）：
 * 同发送者→同频道、归一化正文的 sha1 相同且落库时间在窗口内的既有行
 * 视为 MCP 超时重发，直接复用其 messageId，不新建行、不重广播。
 * 键形状与回执账本 dedupKey 对齐：(from, to/target, sha1(content), 短窗口)——
 * group_post 为广播无显式目标，to 即频道（channelId 含任务/团队归属）；
 * notify_agent 侧同理（text 内嵌 `@目标` 前缀，sha1(text) 即含目标）。
 * 窗口取 5min：MCP 同步 JSON-RPC 超时（-32001）重发多在数十秒~数分钟内到达；
 * 只防抖、不改变任何节流配额。无迁移：纯应用层短窗口探针。
 */
const GROUP_POST_DEDUP_WINDOW_MS = 5 * 60_000;
/** group_post 幂等比对单次最多回溯行数（与 notify 侧同量级）。 */
const GROUP_POST_DEDUP_SCAN_LIMIT = 20;

/**
 * 出站会话锚点回退窗口：内存流（10 分钟 TTL）失效后，取该频道最近一条外部消息
 * 持久化的 chatid 作为目标会话。7 天是刻意放宽——chatid 稳定且锚点只在内存流
 * 取不到时才用；设太短（如沿用 10 分钟）等于没修：agent 隔夜回复仍会回落到
 * 渠道级 lastChatid，多群共用 bot 时错投概率不降。设太长则可能回复到用户已
 * 退群的会话，故取一周。
 */
const WECOM_CHAT_ANCHOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 所有 triggered=false 拦截路径的统一人读提示：本次调用未发布，重发无用。 */
const NOTIFY_NOT_PUBLISHED_HINT =
  '本次调用未在群聊发布任何消息：triggered:false 不是投递失败，请勿重发；请按 reason 处理（throttled 稍后按需重派，duplicate/dedup 说明已有在途或已发送）。';

/**
 * A3：团队维度「无进行中任务」死路的**可执行**提示（me_0000000236）。
 *
 * 为什么必须换掉旧文案：旧文案只让调用方「去创建任务并流转到进行中」，而线上真实
 * 死路是——任务**已经存在**（pending_review 等非进行中态），且状态机不允许回退到
 * in_progress（409）；照旧文案再去「创建一个任务」只会造出第二个任务、依然派不出去，
 * 提示本身把调用方指进了不可达状态。
 *
 * 故本提示给真能走的下一步，并把**任务维度**（taskId）显式摆出来：团队维度的定向
 * 派活门只卡团队维度，任务维度不走它——这才是「任务已存在但状态卡住」时的出路。
 *
 * @param currentTaskId 团队当前任务 id（无 → null：两种文案不同，有则给真实 id 备选）。
 */
function buildNoActiveTaskHint(currentTaskId: string | null): string {
  const taskDimStep = currentTaskId
    ? `① 改用**任务维度**派发——传 taskId=${currentTaskId}（团队维度的定向派活门只卡团队维度，任务维度不走它；该任务不在进行中也不影响，pending_review 之类状态不可回退到 in_progress，别指望改状态解决）；`
    : '① 改用**任务维度**派发——传 taskId=<一个仍在进行中的任务 id>（团队维度的定向派活门只卡团队维度，任务维度不走它；团队没有 currentTaskId 时可指定团队里其它仍在进行中的任务）；';
  return (
    '团队当前没有进行中的任务，定向派活已关闭：本次调用未发布（triggered:false，不是投递失败，请勿重发）。' +
    `可执行的下一步：${taskDimStep}` +
    '② 若确实一个能用的任务都没有，再让主 agent 调用 vteam_task_create 创建任务并流转到进行中（新建任务只是最后一步——已有任务时新建只会造出第二个任务、依然派不出去）；' +
    '③ 子 agent 向上汇报（目标为主 agent）不受本门限制。'
  );
}

/**
 * A2：supersede 的「在途派发」回退扫描窗口（消息表粗筛用）。
 * 比内容去重窗口（60s）宽得多：更正往往发生在目标开工前后数分钟——内容去重窗口
 * 早过了，但派发仍在途（目标还没回执），仍在可更正范围内。
 */
const NOTIFY_SUPERSEDE_WINDOW_MS = 30 * 60_000;

/**
 * A2：更正标记——把被替换的原派发 messageId 写进**可见正文**。
 * 只写库里的隐藏字段没用：目标 agent 读到的就是这段正文，它必须知道「你收到的这条
 * 是对上一条派发的更正、上一条作废」，否则两条指令并存、目标照旧的干（me_0000000238）。
 */
function buildSupersedeMarker(origMessageId: string): string {
  return `【更正此前派发 ${origMessageId}：该条作废，以本条为准】`;
}

/**
 * A2：mentions 里是否命中目标实例（JS 侧判定，避免 JSON path 方言；
 * 与 findRecentIdenticalNotify 同口径：DB 只做粗筛，逐行判定放 JS）。
 */
function mentionsTargetInstance(
  mentions: unknown,
  instanceId: string,
): boolean {
  if (!Array.isArray(mentions)) return false;
  return mentions.some((m) => {
    if (typeof m !== 'object' || m === null) return false;
    const rec = m as { type?: unknown; instanceId?: unknown };
    return rec.type === 'agent' && rec.instanceId === instanceId;
  });
}

/**
 * A1：会话状态是否「可消费派发」。
 * failed（watchdog 判死终态）与 archived（已归档）两态的会话不会消费这条派发——
 * me_0000000080 就是目标会话 failed 时派发永不生效、调用方却只看到 triggered:true。
 * 无会话行（null）也不算可消费：平台会在派发时新建会话，但此刻**没有活会话可作证**。
 */
function isClaimableSessionStatus(status: string | null): boolean {
  return (
    status !== null &&
    status !== SESSION_STATUS.failed &&
    status !== SESSION_STATUS.archived
  );
}

/**
 * join-pending（reply-join 抑制分支）的人读提示：与拦截不同，本次调用
 * 已落库已广播、回执照记，只是不在主 Agent 上开执行 turn。
 */
const JOIN_PENDING_HINT =
  '进度已记录（消息已落库广播、回执照记）：子 Agent 回执（answer）永不在主 Agent 上开执行 turn，主 Agent 只在 fan-out 收敛（drain）时被唤醒；需立即打断请用 type=question/help。';

type WecomStreamInfo = {
  readonly fromUserId?: string;
  readonly fromUserName?: string;
  readonly chattype?: string;
  /** 企微主动推送该会话所需的地址：群聊 = 群 chatid，单聊 = 发送者 userid
   *  （协议上单聊入站帧不返回 chatid，注册流时以 fromUserId 回退填入）。出站按它定位，
   *  否则只能落到渠道级 lastChatid（每条入站覆盖）——多群共用 bot 发错群、单聊发错人，
   *  见 2026-10-16 私聊误投事故。 */
  readonly chatid?: string;
  /** 入站消息实际到达的渠道，决定回信路由；运行时存在但此前未声明 */
  readonly channelId?: string;
};

type WecomExternalMessage = {
  readonly id: string;
  readonly content?: unknown;
  readonly createdAt?: Date | null;
};

function isWecomStreamInfo(value: unknown): value is WecomStreamInfo {
  return typeof value === 'object' && value !== null;
}

function getWecomStreamReader(
  adapter: unknown,
): ((id: string) => WecomStreamInfo | undefined) | null {
  if (typeof adapter !== 'object' || adapter === null) return null;
  const getStream: unknown = Reflect.get(adapter, 'getStream');
  if (typeof getStream !== 'function') return null;
  return (id: string): WecomStreamInfo | undefined => {
    const value: unknown = Reflect.apply(getStream, adapter, [id]);
    return isWecomStreamInfo(value) ? value : undefined;
  };
}

/**
 * 归一化待比对的派发正文：首尾去空白 + 内部连续空白折叠为单空格。
 * 大小写/标点逐字比对（不做 lowercase：CJK 别名对大小写不敏感但误伤更小，
 * 且代理重试多为逐字节重复）。
 */
function normalizeNotifyText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 从 message.content(JSON {text,parts} 或历史脏数据) 中提取正文，无正文回 null。 */
function extractNotifyText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const text = (content as { text?: unknown }).text;
    return typeof text === 'string' ? text : null;
  }
  return null;
}

/** 归一化正文的 sha1（幂等键内容分量：与回执 dedupKey 的 sha1 分支同口径）。 */
function sha1OfNormalizedText(text: string): string {
  return createHash('sha1')
    .update(normalizeNotifyText(text), 'utf8')
    .digest('hex');
}

/** @ 前缀后的尾随标点：剥离后仍与目标名相等即视为已带 mention（如 `@测试，…`）。 */
const MENTION_TRAILING_PUNCT = new Set([
  ',',
  '，',
  '、',
  ':',
  '：',
  ';',
  '；',
  '!',
  '！',
  '?',
  '？',
  '.',
  '。',
  '…',
  ')',
  '）',
  ']',
  '】',
  '」',
  '’',
  "'",
  '"',
  '”',
  '>',
  '》',
]);

/**
 * 内容是否已以目标 mention 开头（notify-dedup B：防 `@名 @名 …` 双前缀）。
 * 规则：trimStart 后以 `@${targetName}` 开头，且后继字符为串尾/空白/标点
 * 即视为已带（如 `@测试 …`、`@测试，请看`）。mid-content 的 mention 永不
 * 剥离；`@测试-2` 之于目标 `测试`（后继 `-` 非边界）仍会补前缀——宁可
 * 显示层重复，不可指派错人。同理 `@测试你好` 这类无分隔粘连会被补前缀，
 * 属已知保守偏向（代理重试多为逐字节重复，粘连自写极少）。
 */
function startsWithTargetMention(content: string, targetName: string): boolean {
  const trimmed = content.trimStart();
  const prefix = `@${targetName}`;
  if (!trimmed.startsWith(prefix)) return false;
  const rest = trimmed.slice(prefix.length);
  if (rest.length === 0) return true;
  const next = rest[0] as string;
  return /\s/.test(next) || MENTION_TRAILING_PUNCT.has(next);
}

/** MCP 工具调用上下文：workerId 来自请求 header `x-worker-id`（controller 解析后闭包注入）。 */
export interface PlatformMcpContext {
  workerId: string;
  /**
   * 双空上下文回填的解析结果（controller 在 handler 前合并入参时注入）：
   * fromFallback=true 表示入参的 taskId/teamId 是**按 worker 最近会话推断**的，
   * 而非调用方显式所传——多团队 worker 上可能推断到非当前会话的团队。
   * 工具据此对失败给出精确指引（要求显式传参），而不是把「推断错团队」
   * 伪装成「目标团队未绑定/未配置」这类误导性报错（线上事故 2026-10-13）。
   */
  resolvedContext?: {
    taskId?: string;
    teamId?: string;
    fromFallback: boolean;
  };
}

/**
 * team-free-chat 双执行上下文：task 维度（任务会话）或 team 维度（团队会话）。
 * callerId 为调用方身份（task 维度=任务实例 id，team 维度=团队成员 id）。
 */
export type ExecContext =
  | { kind: 'task'; taskId: string; callerId: string }
  | { kind: 'team'; teamId: string; callerId: string };

/** chat_history 返回的消息行（text 从 content Json 提取，对齐计划 1.2 契约）。
 *  附件：新数组 `attachments`（多附件，≤MAX_MESSAGE_ATTACHMENTS）为核心字段；
 *  旧三字段保留为「首个附件」投影（旧 MCP 消费者兼容）。无附件时 `attachments=[]`
 *  且三字段 null（Agent 据此调 read_file 读取）。 */
export interface ChatHistoryItem {
  id: string;
  senderType: string;
  senderId: string | null;
  text: string;
  createdAt: string;
  /** 全部附件（新列优先、旧三字段回退单元素；无附件为 []）。 */
  attachments: MessageAttachmentMeta[];
  attachmentUrl?: string | null;
  attachmentName?: string | null;
  attachmentType?: string | null;
  senderInstanceId?: string | null;
}

/**
 * chat_history 分页页：items 为本页消息（时间正序），truncated 表示还有未取消息
 * （DB 分页余量，或响应被 64KB 硬上限裁掉了消息）。
 *
 * `nextBeforeId`（回溯游标）：truncated=true 时为本页**首条**消息 id——
 * 传 `beforeId=nextBeforeId` 即可向更旧方向翻页。这是「取完整一天/完整历史」的
 * 唯一正确路径：sinceId 只能向更新方向走，且被 64KB 上限裁剪后重复使用同一个
 * sinceId 永远返回同一窗口（2026-12-08 日报统计实测：PM 用 sinceId 拉全天，
 * limit=100 仍只回 31 条且翻不回去）。truncated=false 时恒 null。
 */
export interface ChatHistoryPage {
  items: ChatHistoryItem[];
  truncated: boolean;
  total: number;
  /** 回溯游标（仅 truncated=true 时非 null）：传 beforeId=nextBeforeId 取更旧消息。 */
  nextBeforeId: string | null;
}

/**
 * secret_command 模型可见变量元数据（值永不进入本结构：只记录变量名/标签/
 * 是否敏感/是否必填，明文只在进程内存里传给 worker）。
 */
export interface SecretCommandVariableMeta {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
}

/**
 * secret_command 模型可见结果（唯一对外出口）。
 *
 * 只含：原始模板（占位符原样，不含渲染结果）+ 变量元数据/是否已填写 + 状态 +
 * exitCode/signal/timedOut/durationMs + 脱敏截断后的 stdout/stderr 与截断标记 +
 * `disposition`/`timeoutLayer`（is_0000000001 问题 3：让「跑没跑」与「断在哪一层」
 * 机器可判，不再靠 status 猜）。
 * **不含**渲染后命令、argv、cwd、secret、worker 基础设施错误原文。
 */
export interface SecretCommandEnvelope {
  command: string;
  variables: Array<SecretCommandVariableMeta & { provided: boolean }>;
  status: 'succeeded' | 'failed' | 'timeout' | 'cancelled' | 'input_timeout';
  /**
   * 服务端判定的执行事实：`executed`=已下发 worker 并跑完（成败都算），
   * `not_executed`=服务端确定没跑（用户取消 / 输入预算耗尽 / 断开于下发之前）。
   *
   * 注意它**不覆盖**「客户端等待超时、服务端可能仍在执行」那一态——该态结果无处
   * 可送，只能由工具描述的禁止重发规则 + 409 报文承担。
   */
  disposition: SecretCommandDisposition;
  /** 非成功终态的断点层次（`status=succeeded` 恒 null）。 */
  timeoutLayer: SecretCommandTimeoutLayer | null;
  exitCode: number | null;
  /** 进程终止信号；worker 响应契约不回传信号，恒 null（超时由 timedOut 表达）。 */
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** secret_input 等待结果：用户终态（提供/取消）/ 输入预算耗尽 / 客户端断开。 */
type SecretCommandWaitOutcome =
  | {
      kind: 'hook';
      outcome: 'provided' | 'cancelled';
      secrets: Record<string, string> | null;
    }
  | { kind: 'input_timeout' }
  | { kind: 'aborted' };

/**
 * 单会话在飞台账（仅供 409 诊断，`is_0000000001` 问题 3）。字段刻意只留
 * requestId/起始时刻/阶段——**不得**加入命令模板、变量名或任何可能承载敏感值的
 * 内容，409 报文是直接进 Agent 上下文的。
 */
interface SecretCommandInflight {
  requestId: string;
  startedAt: number;
  phase: 'awaiting_input' | 'executing';
}

/** 模板占位符集合（`{{NAME}}`，NAME 同 zod 变量名规则；`{{ name }}` 带空格亦识别）。 */
function secretCommandPlaceholders(template: string): Set<string> {
  const names = new Set<string>();
  const re = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
  for (const match of template.matchAll(re)) {
    names.add(match[1]);
  }
  return names;
}

/** group_post 附件挂载（message 表附件三字段，UX-10；attachmentType 为小写 ext）。 */
export interface GroupPostAttachment {
  attachmentUrl: string;
  attachmentName: string;
  attachmentType: string;
  /**
   * 产出物归属（2026-11-20）：让会话消息里的文件**直接进完整文档站**
   * （`/docs/:taskId?doc=<slug>`，与右侧附件清单同一界面），而不是旧的
   * 独立简陋预览页 `/docs/file?url=`。
   *
   * 归档命中版本 / 拉取归档成功时都有值；纯外部链接（无产出物）则没有 → 前端回退。
   */
  artifactId?: string;
  taskId?: string;
}

/** read_file 返回结构：source 标识内容来源（归档命中 / worker 拉取）。 */
export interface ReadFileResult {
  content: string;
  fileName: string;
  fileRef: string;
  source: 'archive' | 'worker';
  /** maxBytes 截断标记：true 时 content 仅含文件前 maxBytes 字节。 */
  truncated?: boolean;
}

/**
 * 统一派发返回契约 reason 词汇（plan-review todo 3，对齐 docs 31 §3 / 32 §3.1-§3.2，
 * todo 4 消费 `duplicate`；notify-dedup 新增 `dedup`）。
 * - ok：已发布并触发。
 * - duplicate：issue 状态锁拦截（在途同人重复派活），未发布。
 * - dedup：内容幂等命中（同发送者→同目标、同归一化正文、窗口内已有行），
 *   未新建行，直接回既有 messageId。
 * - throttled：@ storm 节流拦截，未发布。
 * - no-active-task：主 agent 门禁拦截（团队当前任务非进行中，定向派活关闭），未发布。
 *   开门前只允许与主 agent 沟通；主 agent 须先建任务并流转到进行中。
 * - join-pending：子 Agent 回执（answer、目标为主 Agent）已落库记账，
 *   但抑制了本次调用在主 Agent 上的执行 turn（主 Agent 只由 fan-out
 *   drain 唤醒或 question/help 打断）。已发布，与其他拦截不同。
 * 拦截语义（notify-dedup 起）：除 join-pending 外，所有 triggered=false 路径均
 * **未落库未广播**，调用方凭 reason 决策，禁止把 triggered:false 当投递失败重发。
 * join-pending 是唯一的例外：消息已落库已广播、回执照记，
 * 只是本次调用不在目标（主 Agent）上开执行 turn。
 */
export type DispatchReason =
  | 'ok'
  | 'duplicate'
  | 'dedup'
  | 'throttled'
  | 'no-active-task'
  | 'join-pending';

/**
 * notify_agent 统一返回契约（plan-review todo 3）：
 * {triggered, reason, origMessageId?, messageId, issueBound} + 既有 channelId/targetInstanceId。
 * - reason 与 triggered 恒成对：triggered=true → reason='ok'；
 *   false → 具体拦因，或 'join-pending'（子 Agent 回执抑制分支：
 *   消息已落库已广播，仅不在主 Agent 上开执行 turn）。
 * - messageId：成功/dedup 命中时为消息 id；duplicate 拦因时为既有在途消息 id
 *   （= origMessageId，便于调用方确认“已送达”而非静默吞掉）；其余拦截路径为
 *   null（该次调用未落库，无行可指；notify-dedup 起由非空改为可空）。
 * - issueBound：调用带 issueId 即 true；缺省 false（hint，不硬拦）。
 * - origMessageId：duplicate 拦因回显 issue 锁关联的原派发消息 id；
 *   dedup 命中时不写 origMessageId（messageId 本身即既有行）。
 * - dispatchAgentMention 内部返回保持 void，triggered 只在本层组装。
 * - claimed（批次 A1）：平台已受理派发 **且** 目标存在可消费的活会话。failed/archived
 *   的会话不会消费这条派发（me_0000000080：目标会话 failed 时派发永远不被消费，
 *   调用方却只看到 triggered:true 而干等）——故 triggered 与 claimed 必须分开看。
 * - sessionStatus（批次 A1）：目标团队会话状态（created/active/running/idle/frozen/
 *   failed/archived）；目标无会话行 → null。
 * - superseded/origMessageId（批次 A2）：本次派发替换了此前对同一目标的在途派发。
 * - channelSwitched/channelSwitchReason（批次 A3）：团队维度被拦后自动改走任务维度。
 */
export interface NotifyAgentResult {
  messageId: string | null;
  channelId: string;
  targetInstanceId: string;
  triggered: boolean;
  reason: DispatchReason;
  /** duplicate 拦因回显的原派发消息 id（todo 4 填充）。 */
  origMessageId?: string;
  /** 阻断时的人读提示；成功时缺省。 */
  hint?: string;
  /** true=本次派发已绑定 issue；false=未带 issueId（提醒，不硬拦）。 */
  issueBound: boolean;
  /**
   * 批次 A1：平台已受理派发 **且** 目标有非 failed/非 archived 的活会话。
   * false 可能只是「本次没派发出去」（拦截路径恒 false），也可能只是「目标会话已死」
   * ——两者靠 sessionStatus 区分（null=尚无会话行；failed/archived=死信）。
   */
  claimed: boolean;
  /** 批次 A1：目标团队会话状态；目标无会话行 → null。 */
  sessionStatus: string | null;
  /** 批次 A2：本次派发替换了此前对同一目标的在途派发（origMessageId 指向被替换那条）。 */
  superseded?: boolean;
  /** 批次 A3：团队维度被 no-active-task 拦下后自动改走了任务维度。 */
  channelSwitched?: 'task';
  /** 批次 A3：换道前的原始拦因（当前恒为 no-active-task）。 */
  channelSwitchReason?: 'no-active-task';
}

/**
 * git_repos_list 返回的脱敏仓库行（T6 P6 读取补齐）。
 * - 无任何凭证 key 明文（GitRepoView 本身即脱敏：credentialRef 永不进视图）。
 * - repoUrl 视同敏感：调用方仅凭授权可见，服务端永不打进日志（日志仅记条数/id）。
 */
export interface GitRepoListItem {
  id: string;
  /** 敏感：仓库地址，仅授权实例可见，禁止日志输出。 */
  repoUrl: string;
  credentialName: string | null;
  authType: string;
  fingerprint: string;
  /** 调用方自身授权（该行 grantedAgents 中属于调用方模板 Agent 的那条）。 */
  permission: string;
  effect: string;
}

/** read_file 常量：默认读取上限 256KB，上限 1MB（与 tools.ts inputSchema max 对齐）。 */
const READ_FILE_DEFAULT_MAX_BYTES = 256 * 1024;
const READ_FILE_MAX_BYTES = 1024 * 1024;

/** chat_history 分页契约（plan-review todo 10，docs 31 §3.4）：默认 20 条，上限 100 条，响应硬上限 64KB。 */
export const CHAT_HISTORY_DEFAULT_LIMIT = 20;
export const CHAT_HISTORY_MAX_LIMIT = 100;
export const CHAT_HISTORY_MAX_BYTES = 64 * 1024;
/** 超 64KB 单条截断标记（纯标记，不做 LLM 摘要）。 */
const CHAT_HISTORY_TRUNCATED_MARKER =
  '[truncated] 单条消息超出 64KB 上限，已截断正文；请用 beforeId 分页追溯';

/** skill_create 常量：SKILL.md 全文服务端强制上限 100KB（与 skills.controller multipart 上限对齐）。 */
const SKILL_CREATE_MAX_BYTES = 100 * 1024;

/**
 * 唤醒正文预算（字符，缺陷 3）：唤醒主 Agent 的正文只取回执增量头部
 * （平台铁律「只发增量」——回执原文完整留在群聊，故此处**不提高**预算）。
 */
export const WAKE_TEXT_BODY_MAX_CHARS = 200;

/**
 * 唤醒正文（缺陷 3）：超预算截断时**附原始 messageId + 详见群聊**，
 * 让接收方仍能定位完整回执（此前硬截断在 200 字符处，接收方无从找原文）。
 */
export function formatWakeBody(
  text: string,
  messageId?: string | null,
): string {
  /**
   * 空正文兜底：调用方漏传 text 时，不要把唤醒消息变成「来自 tmm_xxx：」+ 空白
   * （线上实测：主 Agent 收到一条完全看不出要干什么的唤醒）。给一句明确的下步指引。
   */
  if (!text || !text.trim()) {
    return messageId
      ? `（无回执正文）详见群聊消息 ${messageId}；请汇总本轮各成员产出并给出验收结论。`
      : '（无回执正文）本轮派发已全部完工，请汇总各成员产出并给出验收结论。';
  }
  const truncated = text.length > WAKE_TEXT_BODY_MAX_CHARS;
  const body = truncated ? `${text.slice(0, WAKE_TEXT_BODY_MAX_CHARS)}…` : text;
  if (!messageId) return body;
  return `${body}（${truncated ? '已截断，' : ''}详见群聊消息 ${messageId}）`;
}

/** hook_register 缺省生命周期：expiresInMs 未传时 hook 自注册起 24h 过期（无无限 hook）。 */
const HOOK_DEFAULT_EXPIRES_MS = 24 * 60 * 60 * 1000;

/** memory_list 检索模式的返回项（按需检索，含 content）。 */
interface MemorySearchItem {
  id: string;
  level: string;
  content: string;
  description: string | null;
  tags: Prisma.JsonValue | null;
  createdBy: string;
  createdAt: string;
  sourceAgentId: string | null;
  sourceInstanceId: string | null;
  sourceType: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  channelId: string | null;
}

/** memory_list 列出模式的返回项（无过滤参数）：仅元信息，不含 content，不计引用计数。 */
interface MemoryListItem {
  id: string;
  level: string;
  description: string | null;
  tags: Prisma.JsonValue | null;
  refCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  autoInject: boolean;
  mergedIntoId: string | null;
  teamId: string | null;
  roleId: string | null;
}

/**
 * 平台 MCP 工具实现（阶段 1）。
 *
 * 7 个工具：chat_history / doclib / task_context / group_post / read_file /
 * notify_agent / submit_artifact。
 *
 * 安全边界（设计文档 §4.2/§6）：每个工具 tools/call 前先做 **归属校验**——
 * 该 worker（x-worker-id）须有该 taskId 的 Session（session.findFirst），
 * 否则 403 `PLATFORM_MCP_FORBIDDEN`（模型不能跨任务读数据）。
 *
 * 依赖：PrismaService（全局 PrismaModule）、RealtimeService + IdGeneratorService
 * （RealtimeModule 导出，'m' 前缀与 chat 域同源）、WorkerClient（WorkersModule 导出，
 * FR-41：group_post fileRef 未命中归档时经其从 worker 工作区拉取文件内容落盘归档）、
 * ArtifactsService（ArtifactsModule 导出，submit_artifact text 类型直接落库归档）。
 */
@Injectable()
export class PlatformMcpService implements OnModuleInit {
  private readonly logger = new Logger(PlatformMcpService.name);

  /**
   * reply-join：注册回执结算 hook（以回执的 fromInstanceId = 派发方主 Agent 为 drain 轴）。
   * 必要性：回执若全部走超时过期而非 ack，无其他路径触发 drain，主 Agent 会被永久搁置。
   */
  async onModuleInit(): Promise<void> {
    this.receipts?.registerSettledHook(async (row) => {
      await this.checkAndDrainFanOut({
        teamId: row.teamId,
        mainMemberId: row.fromInstanceId,
        /**
         * 必须给出**可读正文**（2026-11-13 用户反馈）。
         *
         * 回执结算（ack / 超时过期）时本 hook 是 fan-out drain 的唯一触发点；
         * 此前传空串 ⇒ 唤醒消息变成「【子 Agent fan-out 完成】来自 tmm_xxx：」
         * 后面一片空白，主 Agent 根本不知道要汇总什么。
         *
         * 这里给的是「收敛信号」本身：全部外派已结清，该汇总了。
         * 具体是谁完成的、产出是什么，主 Agent 可经 vteam_chat_history 查群聊。
         */
        text: '全部外派回执已结清（已确认或已超时），本轮 fan-out 已收敛；请汇总各成员产出并给出验收结论。',
      });
    });
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly realtime: RealtimeService,
    private readonly workerClient: WorkerClient,
    private readonly workerDispatcher: WorkerDispatcher,
    private readonly artifactsService: ArtifactsService,
    private readonly issuesService: IssuesService,
    private readonly tasksService: TasksService,
    private readonly questionsService: QuestionsService,
    private readonly gitRepos: GitReposService,
    @Optional()
    @Inject(NotificationDispatcherService)
    private readonly outboundDispatcher: NotificationDispatcherService,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    // 技能沉淀（skill_create）：缺省可空——单测/旧装配未提供时调用抛 503
    // 而非启动期崩溃；生产装配由 PlatformMcpModule 提供。
    @Optional()
    @Inject(SkillsService)
    private readonly skillsService?: SkillsService,
    // 回执计数（todo5 待回执看板口径）：缺省可空——单测/旧装配未提供时计数
    // 回退 {pending:0,total:0}，不阻断其余字段；生产装配经 ChatModule 提供。
    @Optional()
    @Inject(MessageReceiptsService)
    private readonly receipts?: MessageReceiptsService,
    @Optional()
    @Inject(TriggerService)
    private readonly timers?: TriggerService,
    // agent-hook（trigger-unification todo-12）：缺省可空——单测/旧装配未提供时
    // hook_register/hook_cancel 调用抛 503 而非启动期崩溃；生产装配经 ChatModule
    //（已 import 且 export HookService，本模块单向依赖）提供，无新增模块边。
    @Optional()
    @Inject(HookService)
    private readonly hooks?: HookService,
    // 团队增员（team_add_member 团队维度）：缺省可空——单测/旧装配未提供时调用抛
    // 503 而非启动期崩溃；生产装配经 TeamsModule（已 import，导出 TeamsService）提供。
    @Optional()
    @Inject(TeamsService)
    private readonly teamsService?: TeamsService,
    // global-notify 触发器 1：@提及站内通知（fire-and-forget）；缺省可空——
    // 生产装配经 ChatModule（已 import 且 re-export GlobalNotifyModule）提供。
    // ⚠️ 位置参数：本参数保持在构造函数**末尾**——单测按位置传参，插在中间会
    // 把后续 feedbackService 等实参整体错位。
    // 平台反馈（feedback_report/feedback_list 平台自助工具）：缺省可空——单测/旧装配
    // 未提供时调用抛 503 而非启动期崩溃；生产装配经 FeedbackModule（已 import，
    // 导出 FeedbackService）提供，无新增模块环。
    @Optional()
    @Inject(FeedbackService)
    private readonly feedbackService?: FeedbackService,
    // 外部用户待应答账本（问题 2）：企微回复成功后按「引用消息 id / 显式标注对象」
    // 销账。缺省可空——单测/旧装配未提供时跳过，不阻断回复主链路。
    @Optional()
    @Inject(ExternalQuestionLedgerService)
    private readonly externalQuestions?: ExternalQuestionLedgerService,
    // 通用凭证管理（vteam_credential / vteam_credential_manage）：缺省可空——单测/旧装配
    // 未提供时调用抛 503；生产装配经 PlatformMcpModule import McpCredentialsModule 提供。
    @Optional()
    @Inject(McpCredentialsService)
    private readonly credentials?: McpCredentialsService,
    // 凭证审计（明文查看 / 定义写操作）：缺省可空——缺失时跳过审计写入不阻断主链路。
    @Optional()
    @Inject(AuditLogsService)
    private readonly auditLogs?: AuditLogsService,
    // 统一检索（search 域 P0，vteam_search）：缺省可空——单测/旧装配未提供时调用抛 503；
    // 生产装配经 PlatformMcpModule import SearchModule 提供，SearchModule 仅依赖全局
    // PrismaService（无反向依赖，无模块环）。
    @Optional()
    @Inject(SearchService)
    private readonly searchService?: SearchService,
    // global-notify 触发器 1：@提及站内通知（fire-and-forget）；缺省可空——
    // 生产装配经 ChatModule（已 import 且 re-export GlobalNotifyModule）提供。
    // ⚠️ 保持在构造函数末尾（位置参数，单测按位传参）。
    @Optional()
    @Inject(GlobalNotifyService)
    private readonly globalNotify?: GlobalNotifyService,
  ) {}

  /**
   * Agent-originated mention 触发硬节流（@ storm 熔断，进程内滑动窗口）。
   * 仅 MCP 路径（groupPost / notifyAgent）咨询；用户路径（chat.service
   * createMessage）永不经过此处。
   */
  private readonly mentionThrottle = new MentionThrottle();

  /**
   * secret_command 单会话 in-flight 门（进程内 Map，key=平台 Session 主键）。
   * 为什么不用 reply-pending 查询做并发门：「查 pending questions → 创建」两步
   * 非原子（并发两次都能查到空），且 pending 行按 taskId 过滤会把同任务不同会话
   * 误伤；故由处理器自持同步门——进入即占位，settle（含异常）必释放。
   *
   * 存 Map 而非 Set（is_0000000001 问题 3）：409 必须能报出「上一次请求现在到底在
   * 干什么、等了多久」，否则调用方会把「客户端超时后仍存活的请求」当成真冲突继续
   * 重试 → 重复执行。值不含任何敏感信息。
   */
  private readonly secretCommandInflight = new Map<
    string,
    SecretCommandInflight
  >();

  /**
   * chat_history：任务群聊历史消息（按需拉取，替代自动注入的群聊历史）。
   * 分页返回 {items, truncated, total, nextBeforeId}：无游标取最近 limit 条（默认 20），
   * beforeId 倒序翻页，sinceId 正序续拉；响应超 64KB 按条裁剪并标记 truncated。
   * truncated=true 时带 nextBeforeId（本页首条 id）：向更旧方向翻页必须用它
   * （beforeId=nextBeforeId 逐页回溯），sinceId 无法回溯（见 ChatHistoryPage 注释）。
   */
  async chatHistory(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      /** DM 对端成员 id（tmm_ 前缀）：传即进 DM 模式，按 (团队, 该成员) 定位私聊频道。 */
      teamMemberId?: string;
      /** 调用方实例 id：DM 模式必填（实例级归属绑定），群聊模式可选。 */
      selfInstanceId?: string;
      sinceId?: string;
      /** 倒序游标：仅返回 id 小于该值的消息（倒序翻页；与 sinceId 同传时 beforeId 决定倒序）。 */
      beforeId?: string;
      limit?: number;
    },
  ): Promise<ChatHistoryPage> {
    if (args.teamMemberId && !args.selfInstanceId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '私聊历史需声明调用方身份（selfInstanceId），禁止匿名访问',
      });
    }
    const exec = await this.resolveExecContext(ctx, args);
    if (args.teamMemberId) {
      return this.chatHistoryDm(exec, ctx, args.teamMemberId, {
        sinceId: args.sinceId,
        beforeId: args.beforeId,
        limit: args.limit,
      });
    }
    const channel =
      exec.kind === 'task'
        ? await this.findGroupChannelForTask(exec.taskId)
        : await this.findTeamGroupChannel(exec.teamId);
    if (!channel) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
        message: '任务群聊频道不存在',
      });
    }
    return this.queryHistoryPage(channel.id, {
      sinceId: args.sinceId,
      beforeId: args.beforeId,
      limit: args.limit,
    });
  }

  /**
   * chat_history DM 模式（T6 D6：同团队 DM + 审计，不做全量 DM 开放）。
   * 按 (执行团队, peerMemberId) 定位 private 频道，三门：
   * caller-is-endpoint（callerId === channel.teamMemberId）+ 同 teamId +
   * worker-team 会话绑定（assertWorkerTeam，经 resolveExecContext 按
   * selfInstanceId 实例级绑定，对齐 memoryUpdate/gitReposList 落库先例；
   * DM 模式 selfInstanceId 必填，缺失 403）。
   * 任一不满足 → 403；频道不存在 → 404。每次访问写审计日志（仅 id，不记内容）。
   */
  private async chatHistoryDm(
    exec: ExecContext,
    ctx: PlatformMcpContext,
    peerMemberId: string,
    opts: { sinceId?: string; beforeId?: string; limit?: number },
  ): Promise<ChatHistoryPage> {
    const execTeamId =
      exec.kind === 'team' ? exec.teamId : await this.teamIdOfTask(exec.taskId);
    if (!execTeamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '私聊历史需要团队上下文，禁止跨团队访问',
      });
    }
    // 复核沿用已解析出的调用方身份（不传会让多会话 worker 上二次判定失败）
    await this.assertWorkerTeam(ctx, execTeamId, exec.callerId);
    const channel = await this.prisma.chatChannel.findFirst({
      where: {
        teamMemberId: peerMemberId,
        type: CHANNEL_TYPE.private,
        deletedAt: null,
      },
    });
    if (!channel) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
        message: '私聊频道不存在',
      });
    }
    if ((channel as { teamId?: string | null }).teamId !== execTeamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '仅同团队私聊可读，禁止跨团队访问',
      });
    }
    if (
      (channel as { teamMemberId?: string | null }).teamMemberId !==
      exec.callerId
    ) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '仅私聊端点可读该私聊历史',
      });
    }
    this.logger.log(
      `[mcp] chat_history DM 访问 team=${execTeamId} channel=${channel.id} caller=${exec.callerId}`,
    );
    return this.queryHistoryPage(channel.id, {
      sinceId: opts.sinceId,
      beforeId: opts.beforeId,
      limit: opts.limit,
    });
  }

  private async queryHistoryPage(
    channelId: string,
    opts: { sinceId?: string; beforeId?: string; limit?: number },
  ): Promise<ChatHistoryPage> {
    const limit = this.normalizeLimit(opts.limit);
    const backward = !!opts.beforeId || !opts.sinceId;
    const idFilter: { gt?: string; lt?: string } = {};
    if (opts.sinceId) idFilter.gt = opts.sinceId;
    if (opts.beforeId) idFilter.lt = opts.beforeId;
    const rows = await this.prisma.message.findMany({
      where: {
        channelId,
        ...(Object.keys(idFilter).length > 0 ? { id: idFilter } : {}),
      },
      orderBy: { id: backward ? 'desc' : 'asc' },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const window = hasMore ? rows.slice(0, limit) : rows;
    const items = (backward ? [...window].reverse() : window).map((row) =>
      this.toChatHistoryItem(row),
    );
    const total = await this.prisma.message.count({ where: { channelId } });
    const page: ChatHistoryPage = {
      items,
      truncated: hasMore,
      total,
      // 回溯游标先置临时值（窗口首条 id，与终值同长）：64KB 预算必须把该字段算进去，
      // 否则单条超长场景加上游标后会越过红线（多裁场景同理由 size() 全程含它）。
      nextBeforeId: items[0]?.id ?? null,
    };
    this.enforceHistoryMaxBytes(page);
    // 字节上限可能裁剪 items（多裁/单裁），最终游标按裁剪后的窗口首条重置；
    // 未截断则无更旧消息可回溯 → null。
    page.nextBeforeId = page.truncated ? (page.items[0]?.id ?? null) : null;
    return page;
  }

  private enforceHistoryMaxBytes(page: ChatHistoryPage): void {
    const size = () => Buffer.byteLength(JSON.stringify(page), 'utf8');
    while (page.items.length > 1 && size() > CHAT_HISTORY_MAX_BYTES) {
      page.items.shift();
      page.truncated = true;
    }
    if (page.items.length === 1 && size() > CHAT_HISTORY_MAX_BYTES) {
      const only = page.items[0];
      const marker = CHAT_HISTORY_TRUNCATED_MARKER;
      const fixed = Buffer.byteLength(
        JSON.stringify({ ...only, text: '' }),
        'utf8',
      );
      const envelope =
        Buffer.byteLength(JSON.stringify({ ...page, items: [] }), 'utf8') - 2;
      let budget =
        CHAT_HISTORY_MAX_BYTES -
        fixed -
        envelope -
        Buffer.byteLength(marker, 'utf8');
      budget = Math.max(0, budget);
      let head = only.text.slice(0, budget);
      let guard = 8;
      while (
        head.length > 0 &&
        guard-- > 0 &&
        Buffer.byteLength(
          JSON.stringify({
            ...page,
            items: [{ ...only, text: head + marker }],
          }),
          'utf8',
        ) > CHAT_HISTORY_MAX_BYTES
      ) {
        const cur = Buffer.byteLength(
          JSON.stringify({
            ...page,
            items: [{ ...only, text: head + marker }],
          }),
          'utf8',
        );
        const excess = cur - CHAT_HISTORY_MAX_BYTES;
        const headBytes = Math.max(1, Buffer.byteLength(head, 'utf8'));
        const drop = Math.min(
          head.length,
          Math.max(1, Math.ceil((excess * head.length) / headBytes)),
        );
        head = head.slice(0, head.length - drop);
      }
      page.items = [{ ...only, text: head + marker }];
      page.truncated = true;
    }
  }

  /**
   * git_repos_list：调用方被授权仓库只读清单（T6 P6 读取补齐）。
   * task_create 式双上下文 + selfInstanceId：resolveExecContext 解析执行上下文
   * （归属冒充先行 403）；授权按模板 Agent 过滤——GitRepoGrant 以模板 agentId
   * 键控，调用方实例 id 先经 TeamMember 解析为模板 agentId（解析不到时回退
   * callerId 本身，兼容 session.agentId 形态）。
   * 仅返回调用方持有未吊销授权的行（findAll 本身只含未吊销行）；行脱敏：
   * 无凭证 key 明文（视图天然不含 credentialRef），repoUrl 视同敏感（不记日志）。
   * 已知局限：worker 凭证下发是 worker 级共享（同 worker 多实例 key 明文共存，
   * 见 WorkersService.dispatchGitCredentials），本工具只做实例级读控制，
   * 非执行隔离——真隔离需下发期按实例过滤或 git 执行层强制 permission。
   */
  async gitReposList(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
    },
  ): Promise<{ repos: GitRepoListItem[] }> {
    const exec = await this.resolveExecContext(ctx, args);
    const callerAgentId = await this.resolveCallerAgentId(exec.callerId);
    const views: GitRepoView[] = await this.gitRepos.findAll();
    const repos: GitRepoListItem[] = [];
    for (const view of views) {
      const grant = view.grantedAgents.find((g) => g.agentId === callerAgentId);
      if (!grant) continue;
      repos.push({
        id: view.id,
        repoUrl: view.repoUrl,
        credentialName: view.credentialName,
        authType: view.authType,
        fingerprint: view.fingerprint,
        permission: grant.permission,
        effect: grant.effect,
      });
    }
    this.logger.log(
      `[mcp] git_repos_list caller=${exec.callerId} repos=${repos.length}`,
    );
    return { repos };
  }

  /**
   * 调用方实例 → 模板 Agent：授权表以模板 agentId 键控，实例 id 需经成员行换算。
   */
  private async resolveCallerAgentId(callerId: string): Promise<string> {
    return (await this.resolveMemberAgentId(callerId)) ?? callerId;
  }

  /**
   * 成员实例 id → 模板 Agent id 的**唯一查法**（team_members 行取 agent_id）。
   * 成员行缺失 ⇒ null（不猜、不回退成实例 id）。
   */
  private async resolveMemberAgentId(memberId: string): Promise<string | null> {
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
      select: { agentId: true },
    });
    return member?.agentId ?? null;
  }

  /**
   * 产出物作者 Agent 解析（提交者实例 id → 模板 Agent id；解析不到 ⇒ null）。
   *
   * 沿用既有成员解析（`resolveMemberAgentId`，与 `resolveCallerAgentId` 同一查法）：
   * team_members 行的 agent_id 就是执行该成员的模板 Agent。
   *
   * 与 `resolveCallerAgentId` 的唯一差别：**查不到 ⇒ null**（而不是回退成实例 id）。
   * 理由有二：
   * 1. `artifact_versions.author_agent_id` 是 **Agent 外键**（schema.prisma
   *    `author Agent? @relation("ArtifactAuthor", ...)`），塞实例 id（tmm_…）会撞 FK；
   * 2. 协调度指标按 **Agent id** 归岗，实例 id 本就归不了岗，写进去只会把产出物
   *    推进「未归属」桶，掩盖「谁产出了交付物」（见 coordination-metrics.service.ts）。
   *
   * **绝不抛错**：解析失败降级为 null（等价于人工提交），缺作者不能把一次正常的
   * 产出物提交搞失败。
   */
  private async resolveArtifactAuthorAgentId(
    instanceId: string,
  ): Promise<string | null> {
    try {
      return await this.resolveMemberAgentId(instanceId);
    } catch (err) {
      this.logger.warn(
        `[mcp] 产出物作者解析失败（降级为 NULL）instance=${instanceId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /**
   * hook_register：agent 注册"稍后唤醒我"（trigger-unification todo-12）。
   * task_create 式双上下文 + selfInstanceId：resolveExecContext 解析执行上下文
   * （未知 scope 400、跨任务/跨团队冒充 403）；ownerInstanceId 服务端取自
   * exec.callerId（拒绝客户端传入，防冒充）；channelId 服务端按执行上下文解析
   * 为任务/团队群聊频道（拒绝客户端指定任意频道）；target 目标实例缺省为调用
   * 方自身，显式传时必须落在执行团队内（否则 403）。
   * kind/time 语义校验失败（HookService loud throw）统一转 400，不泄漏 500。
   */
  async hookRegister(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      kind: string;
      wakeText: string;
      targetInstanceId?: string;
      dueAt?: string;
      delayMs?: number;
      repeatIntervalMs?: number;
      repeatMaxFires?: number;
      expiresInMs?: number;
      graceMs?: number;
      dedupKey?: string;
    },
  ): Promise<{
    hookId: string;
    status: string;
    kind: string;
    dueAt: string | null;
    expiresAt: string;
    repeatIntervalMs: number | null;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    const hooks = this.requireHookService();
    const ownerInstanceId = exec.callerId;
    const scopeType = exec.kind;
    const scopeId = exec.kind === 'task' ? exec.taskId : exec.teamId;
    if (!isHookKind(args.kind)) {
      throw new BadRequestException(
        `未知 hook kind ${args.kind}（v1 白名单：${Object.values(HOOK_KIND).join(',')}）`,
      );
    }
    const now = new Date();
    let dueAt: Date | null = null;
    if (args.kind === HOOK_KIND.TIME) {
      dueAt = this.parseHookDue(args.dueAt, args.delayMs, now);
    } else if (args.dueAt !== undefined || args.delayMs !== undefined) {
      throw new BadRequestException(
        'all_idle hook 不接受 dueAt/delayMs（静默由全局 poll 评估）',
      );
    }
    const repeatIntervalMs =
      typeof args.repeatIntervalMs === 'number' &&
      Number.isFinite(args.repeatIntervalMs) &&
      args.repeatIntervalMs > 0
        ? Math.floor(args.repeatIntervalMs)
        : null;
    // 周期 hook 缺省活 30d（一次性仍 24h）；显式 expiresInMs 由 HookService
    // 按一次性 7d / 周期 90d 的上界复核。
    const expiresInMs =
      args.expiresInMs ??
      (repeatIntervalMs !== null
        ? HOOK_REPEAT_DEFAULT_TTL_MS
        : HOOK_DEFAULT_EXPIRES_MS);
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
      throw new BadRequestException('expiresInMs 须为正数（毫秒）');
    }
    const expiresAt = new Date(now.getTime() + Math.floor(expiresInMs));
    if (dueAt && dueAt.getTime() >= expiresAt.getTime()) {
      throw new BadRequestException(
        'time hook 的 dueAt 必须早于 expiresAt（否则到期即过期，永不唤醒）',
      );
    }
    const execTeamId =
      exec.kind === 'team' ? exec.teamId : await this.teamIdOfTask(exec.taskId);
    if (!execTeamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '该任务无团队归属，无法注册 hook',
      });
    }
    const channel =
      exec.kind === 'team'
        ? await this.findTeamGroupChannel(exec.teamId)
        : await this.findGroupChannelForTask(exec.taskId);
    if (!channel) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
        message: '任务群聊频道不存在，无法注册 hook',
      });
    }
    const targetInstanceId = args.targetInstanceId ?? ownerInstanceId;
    const targetMember = await this.prisma.teamMember.findFirst({
      where: { id: targetInstanceId, teamId: execTeamId },
      select: { id: true },
    });
    if (!targetMember) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `目标实例 ${targetInstanceId} 不在当前团队，禁止跨团队注册`,
      });
    }
    const dedupKey =
      args.dedupKey ??
      buildHookDedupKey(
        scopeType,
        `${scopeId}:${ownerInstanceId}:${now.getTime()}`,
      );
    let hook: { id: string; status: string; kind: string };
    try {
      const created = await hooks.registerHook({
        scopeType,
        scopeId,
        ownerInstanceId,
        kind: args.kind,
        wakeText: args.wakeText,
        target: {
          taskId: exec.kind === 'task' ? exec.taskId : null,
          teamId: execTeamId,
          channelId: channel.id,
          targetInstanceId,
        },
        dueAt,
        graceMs: args.graceMs ?? null,
        repeatIntervalMs,
        repeatMaxFires: args.repeatMaxFires ?? null,
        expiresAt,
        dedupKey,
      });
      hook = created as unknown as {
        id: string;
        status: string;
        kind: string;
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(
        err instanceof Error ? err.message : String(err),
      );
    }
    const row = (await this.prisma.hook.findUnique({
      where: { id: hook.id },
      select: { dueAt: true, expiresAt: true },
    })) as unknown as { dueAt: Date | null; expiresAt: Date } | null;
    this.logger.log(
      `[mcp] hook_register caller=${ownerInstanceId} kind=${hook.kind} hook=${hook.id}`,
    );
    return {
      hookId: hook.id,
      status: hook.status,
      kind: hook.kind,
      dueAt: row?.dueAt ? new Date(row.dueAt).toISOString() : null,
      expiresAt:
        row?.expiresAt != null
          ? new Date(row.expiresAt).toISOString()
          : expiresAt.toISOString(),
      repeatIntervalMs,
    };
  }

  /**
   * hook_cancel：按 hookId 或 dedupKey 取消（trigger-unification todo-12）。
   * 服务端复核：hook 归属团队必须等于执行团队（跨团队 403）；调用方须为 hook
   * 所有者（ownerInstanceId === callerId 逐字相等）或是执行团队的主 Agent
   *（team.mainAgentMemberId，agent 平面的 admin 等价——MCP 无用户 JWT，
   * 不能按 REST 那样查用户角色）。已终态行幂等直返（HookService 状态机）。
   */
  async hookCancel(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      hookId?: string;
      dedupKey?: string;
    },
  ): Promise<{ hookId: string; status: string }> {
    const exec = await this.resolveExecContext(ctx, args);
    const hooks = this.requireHookService();
    const key = args.hookId ?? args.dedupKey;
    if (!key) {
      throw new BadRequestException('hookId 与 dedupKey 至少传一个');
    }
    let hook = (await this.prisma.hook.findUnique({
      where: { id: key },
    })) as unknown as {
      id: string;
      ownerInstanceId: string;
      scopeType: string;
      scopeId: string;
      status: string;
    } | null;
    if (!hook) {
      hook = (await this.prisma.hook.findUnique({
        where: { dedupKey: key },
      })) as unknown as {
        id: string;
        ownerInstanceId: string;
        scopeType: string;
        scopeId: string;
        status: string;
      } | null;
    }
    if (!hook) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.HOOK_NOT_FOUND,
        message: `hook ${key} 不存在`,
      });
    }
    const execTeamId =
      exec.kind === 'team' ? exec.teamId : await this.teamIdOfTask(exec.taskId);
    const hookTeamId = await this.resolveHookTeamId({
      scopeType: hook.scopeType,
      scopeId: hook.scopeId,
      ownerInstanceId: hook.ownerInstanceId,
    });
    if (!hookTeamId || !execTeamId || hookTeamId !== execTeamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: 'hook 不属于当前团队，禁止跨团队取消',
      });
    }
    if (hook.ownerInstanceId !== exec.callerId) {
      const team = await this.prisma.team.findUnique({
        where: { id: hookTeamId },
        select: { mainAgentMemberId: true },
      });
      if (
        (team as { mainAgentMemberId?: string | null } | null)
          ?.mainAgentMemberId !== exec.callerId
      ) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: '仅 hook 所有者或主 Agent 可取消',
        });
      }
    }
    const cancelled = (await hooks.cancelHook(hook.id)) as unknown as {
      id: string;
      status: string;
    };
    this.logger.log(
      `[mcp] hook_cancel caller=${exec.callerId} hook=${cancelled.id} status=${cancelled.status}`,
    );
    return { hookId: cancelled.id, status: cancelled.status };
  }

  private requireHookService(): HookService {
    if (!this.hooks) {
      throw new ServiceUnavailableException(
        'hook 服务未装配（HookService 缺失），请联系管理员',
      );
    }
    return this.hooks;
  }

  private parseHookDue(
    dueAt: string | undefined,
    delayMs: number | undefined,
    now: Date,
  ): Date {
    if (dueAt !== undefined && delayMs !== undefined) {
      throw new BadRequestException('dueAt 与 delayMs 二选一，不可同传');
    }
    if (dueAt !== undefined) {
      const parsed = new Date(dueAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('dueAt 非法（须为 ISO 时间字符串）');
      }
      return parsed;
    }
    if (delayMs !== undefined) {
      if (!Number.isFinite(delayMs) || delayMs <= 0) {
        throw new BadRequestException('delayMs 须为正数（毫秒）');
      }
      return new Date(now.getTime() + Math.floor(delayMs));
    }
    throw new BadRequestException(
      'time hook 必须带 dueAt 或 delayMs（到期唤醒时刻）',
    );
  }

  private async resolveHookTeamId(hook: {
    scopeType: string;
    scopeId: string;
    ownerInstanceId: string;
  }): Promise<string | null> {
    if (hook.scopeType === 'team') return hook.scopeId;
    if (hook.scopeType === 'task') {
      try {
        return await this.teamIdOfTask(hook.scopeId);
      } catch {
        return null;
      }
    }
    const member = await this.prisma.teamMember.findUnique({
      where: { id: hook.ownerInstanceId },
      select: { teamId: true },
    });
    return (member as { teamId?: string | null } | null)?.teamId ?? null;
  }

  /**
   * doclib：任务产出物文档库。
   * - 无 artifactId → 产出物清单 `{artifacts: [{id, type, title, category, currentVersion, updatedAt}]}`（category 为空即未分类）
   * - 有 artifactId → 指定版本全文（缺省 currentVersion），顶层附 `category`；doc/file（filePath 非空）
   *   附 `fileUrl`（contentRef 归一化，FILE-02）。
   */
  async doclib(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      artifactId?: string;
      version?: number;
      selfInstanceId?: string;
    },
  ): Promise<unknown> {
    args.selfInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );

    if (!args.artifactId) {
      const artifacts = await this.prisma.artifact.findMany({
        where: { taskId: args.taskId },
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          type: true,
          title: true,
          category: true,
          currentVersion: true,
          updatedAt: true,
        },
      });
      return {
        artifacts: artifacts.map((a) => ({
          id: a.id,
          type: a.type,
          title: a.title,
          category: a.category ?? null,
          currentVersion: a.currentVersion,
          updatedAt: a.updatedAt.toISOString(),
        })),
      };
    }

    const artifact = await this.prisma.artifact.findFirst({
      where: { id: args.artifactId, taskId: args.taskId },
      select: {
        id: true,
        type: true,
        title: true,
        category: true,
        currentVersion: true,
        updatedAt: true,
      },
    });
    if (!artifact) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.ARTIFACT_NOT_FOUND,
        message: '产出物不存在或不属于该任务',
      });
    }
    const versionNumber = args.version ?? artifact.currentVersion;
    const version = await this.prisma.artifactVersion.findUnique({
      where: {
        artifactId_version: { artifactId: artifact.id, version: versionNumber },
      },
    });
    if (!version) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.VERSION_NOT_FOUND,
        message: `产出物版本 v${versionNumber} 不存在`,
      });
    }
    return {
      id: artifact.id,
      type: artifact.type,
      title: artifact.title,
      category: artifact.category ?? null,
      currentVersion: artifact.currentVersion,
      updatedAt: artifact.updatedAt.toISOString(),
      version: this.toArtifactVersionDto(version),
    };
  }

  /**
   * task_context：任务概览（title/description/status/mainAgentMemberId/backgroundDocs
   * /longRunning，长期值班任务标记缺省 false）
   * + 群聊频道 id + 团队 agentMembers（团队成员列表，实例形状
   * {id: 成员 id, alias, agentId, name, role, main}，main 按 team.mainAgentMemberId 判定）。
   */
  async taskContext(
    ctx: PlatformMcpContext,
    args: { taskId: string; selfInstanceId?: string },
  ) {
    args.selfInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    const task = await this.prisma.task.findUnique({
      where: { id: args.taskId },
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        backgroundDocs: true,
        teamId: true,
        longRunning: true,
      },
    });
    if (!task) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    const ctxTeamId = (task as { teamId?: string | null }).teamId ?? null;
    const ctxTeam = ctxTeamId
      ? await this.prisma.team.findUnique({
          where: { id: ctxTeamId },
          select: { mainAgentMemberId: true },
        })
      : null;
    const ctxMainId =
      (ctxTeam as { mainAgentMemberId?: string | null } | null)
        ?.mainAgentMemberId ?? null;
    const [channel, agentRows] = await Promise.all([
      this.findGroupChannelForTask(args.taskId),
      ctxTeamId
        ? this.prisma.teamMember.findMany({
            where: { teamId: ctxTeamId },
            orderBy: [{ agentId: 'asc' }, { seq: 'asc' }],
            select: {
              id: true,
              alias: true,
              seq: true,
              agentId: true,
              agent: { select: { id: true, name: true } },
              role: { select: { key: true, name: true } },
            },
          })
        : Promise.resolve([]),
    ]);
    // todo5 待回执看板口径（31 篇 §3.4）：n/N 计数，仅计数不做分析页。
    const pendingReceipts = await this.pendingReceiptCounts(args.taskId);
    return {
      id: task.id,
      title: task.title,
      description: task.description,
      status: task.status,
      mainAgentMemberId: ctxMainId,
      backgroundDocs: task.backgroundDocs ?? [],
      longRunning: task.longRunning ?? false,
      channelId: channel?.id ?? null,
      pendingReceipts,
      agentMembers: agentRows.map((r) => ({
        id: r.id,
        alias: r.alias,
        agentId: r.agentId,
        name: r.agent.name,
        // D1：`role` 字段名保留，值为成员绑定角色的机器键 `AgentRole.key`；未绑 → null。
        role: roleKeyOf(r as { role?: { key: string; name: string } | null }),
        main: r.id === ctxMainId,
      })),
    };
  }

  /**
   * 待回执 n/N 计数（todo5，31 篇 §3.4）：receipts 未装配时回退零值，
   * 查询失败 warn 后回退零值——计数缺席不阻断 task_context/team_view 主体。
   */
  private async pendingReceiptCounts(
    taskId: string,
  ): Promise<{ pending: number; total: number }> {
    if (!this.receipts) {
      return { pending: 0, total: 0 };
    }
    try {
      return await this.receipts.countPending({ taskId });
    } catch (err) {
      this.logger.warn(
        `[mcp] pendingReceipts 查询失败 task=${taskId}（回退零值）：${err instanceof Error ? err.message : String(err)}`,
      );
      return { pending: 0, total: 0 };
    }
  }

  /**
   * group_post：向任务群聊发布消息（triggerless：仅落库+广播，无 triggered 字段；
   * 其 @ 提及触发走内部 dispatchAgentMention fire-and-forget，不向调用方返回触发状态。
   * 需要触发状态的定向派发请用 notify_agent（统一返回契约见 NotifyAgentResult）。
   * - senderType=agent、senderId=发送者 agent id（从 selfInstanceId 实例行解析，角色渲染）、
   *   senderInstanceId=selfInstanceId（精确归属）双写（assertWorkerTask 校验 selfInstanceId
   *   为活跃执行实例后精确落库）。
   * - fileRef 可选：命中该 taskId 已归档产出物（artifactVersion.filePath 非空，
   *   contentRef 归一化相等）→ 挂附件三字段（attachmentUrl/attachmentName/attachmentType）。
   * - 先落库后广播（08 篇 §7.3）：`realtime.broadcast(CHAT_MESSAGE_NEW, {message}, {channel})`。
   */
  async groupPost(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      content: string;
      fileRef?: string;
      completion?: {
        targetInstanceId: string;
        type?: 'answer';
        stage?: 'process' | 'end';
      };
    },
  ): Promise<{
    messageId: string;
    channelId: string;
    attachment: GroupPostAttachment | null;
    completion?: {
      targetInstanceId: string;
      type: 'answer';
      stage: 'process' | 'end';
      reason: 'join-pending';
    };
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    // 身份归一（2026-11-17）：args.selfInstanceId 现已可选，而后续逻辑（发送者、
    // team_main 比对、落库 senderInstanceId）一律按「席位」语义使用它
    // ⇒ 用解析结果回写，避免 undefined 透传。
    args.selfInstanceId = exec.callerId;
    const isTeam = exec.kind === 'team';
    // 任务维度 taskId 透传；团队维度无任务（Message.taskId 可空，落库 taskId: null）。
    const effTaskId: string | null = isTeam ? null : exec.taskId;
    const channel = isTeam
      ? await this.ensureTeamGroupChannelByTeam(exec.teamId)
      : await this.ensureTeamGroupChannel(effTaskId as string);
    const instanceId = exec.callerId;
    const teamId = isTeam
      ? exec.teamId
      : await this.teamIdOfTask(effTaskId as string);
    let completionMainId: string | null = null;
    if (args.completion) {
      if (!teamId) {
        throw new BadRequestException('completion 需要明确的团队归属');
      }
      completionMainId = await this.mainMemberOfTeam(teamId);
      if (
        !completionMainId ||
        args.completion.targetInstanceId !== completionMainId ||
        instanceId === completionMainId
      ) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
          message:
            'group_post completion 只能由子 Agent 向本团队主 Agent 登记完工回执',
        });
      }
    }
    // 内容幂等探针（MCP -32001 超时重发去重）：窗口内同发送者→同频道已有
    // 同 sha1(归一化正文) 行 → 复用既有 messageId，不新建行、不重广播。
    // 读错 fail-open（继续正常落库）。附件/mentions 解析在命中时直接跳过。
    const groupDedupHit = await this.findRecentIdenticalGroupPost(
      channel.id,
      instanceId,
      args.content,
    );
    if (groupDedupHit) {
      this.logger.warn(
        `[mcp] group_post 内容幂等命中 from=${instanceId} channel=${channel.id} reuse=${groupDedupHit}（未新建行）`,
      );
      if (args.completion && teamId && completionMainId) {
        await this.writeJoinAuditReceipt({
          messageId: groupDedupHit,
          taskId: effTaskId,
          teamId,
          fromInstanceId: instanceId,
          toInstanceId: completionMainId,
          content: args.content,
          issueId: null,
        });
        await this.ackAndDrain({
          teamId,
          mainMemberId: completionMainId,
          reporterInstanceId: instanceId,
          text: args.content,
          messageId: groupDedupHit,
        });
        return {
          messageId: groupDedupHit,
          channelId: channel.id,
          attachment: null,
          completion: {
            targetInstanceId: completionMainId,
            type: 'answer',
            stage: args.completion.stage ?? 'process',
            reason: 'join-pending',
          },
        };
      }
      return {
        messageId: groupDedupHit,
        channelId: channel.id,
        attachment: null,
      };
    }
    // fileRef 归档命中仅任务维度可用（按 taskId 查已归档产出物）；团队维度无归档可命中。
    const attachment =
      args.fileRef && !isTeam
        ? await this.resolveAttachment(ctx, effTaskId as string, args.fileRef)
        : undefined;
    const { mentions } = isTeam
      ? await this.parseTeamPostMentions(exec.teamId, args.content)
      : await this.parseGroupPostMentions(effTaskId as string, args.content);

    const message = await this.prisma.message.create({
      data: {
        id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
        channelId: channel.id,
        taskId: effTaskId,
        senderType: SENDER_TYPE.agent,
        senderId: isTeam
          ? await this.resolveTeamSenderAgentId(exec.teamId, instanceId)
          : await this.resolveSenderAgentId(effTaskId as string, instanceId),
        senderInstanceId: instanceId,
        content: { text: args.content, parts: [] } as Prisma.InputJsonValue,
        mentions: (mentions ?? null) as Prisma.InputJsonValue | null,
        status: MESSAGE_STATUS.sent,
        // 旧三字段投影（首个附件；旧 MCP 消费者兼容）
        ...(attachment
          ? {
              attachmentUrl: attachment.attachmentUrl,
              attachmentName: attachment.attachmentName,
              attachmentType: attachment.attachmentType,
            }
          : {}),
        /**
         * 新数组列是**唯一真相**（2026-11-20）：同时携带产出物归属
         * `artifactId` + `taskId`，让会话消息里的文件能直接跳完整文档站
         * （与右侧附件清单同一界面），而不是旧的独立预览页。
         */
        ...(attachment
          ? {
              attachments: [
                {
                  url: attachment.attachmentUrl,
                  name: attachment.attachmentName,
                  ext: attachment.attachmentType,
                  ...(attachment.artifactId
                    ? {
                        artifactId: attachment.artifactId,
                        taskId: attachment.taskId,
                      }
                    : {}),
                },
              ],
            }
          : {}),
      } as any,
    });

    await this.realtime.broadcast(
      EVENT_TYPES.CHAT_MESSAGE_NEW,
      { message: this.toMessageDto(message) },
      { type: 'channel', id: channel.id },
    );

    // global-notify 触发器 1：群消息 mentions 命中 user/all → 站内通知
    // （fire-and-forget，失败只记日志；@all 由服务展开为团队全部人类成员）。
    if (Array.isArray(mentions) && mentions.length > 0 && this.globalNotify) {
      void this.globalNotify.onMessageCreated({
        messageId: message.id as string,
        channelId: channel.id,
        teamId: (isTeam ? exec.teamId : teamId) ?? null,
        senderType: SENDER_TYPE.agent,
        senderId: (message as any).senderId ?? null,
        senderUserId: null,
        mentions,
        bodyText: typeof args.content === 'string' ? args.content : '',
      });
    }

    // 批次 A4：群帖是两条销账路径的触发面（**只减不增**，me_0000000030）：
    //   ① 正文精确引用了派发 messageId ⇒ 该派发的 pending 回执行结账
    //      （引用即销账，me_0000000237；治「群聊答复不算回执」的误报催办，me_0000000016）；
    //   ② 发言者是主 Agent ⇒ 它收到的 question/help 回执行结账
    //      （me_0000000061：主 Agent 明明答了，账本却一直 pending ⇒ 平台反催主 Agent）。
    await this.settleReceiptsAfterDelivery({
      teamId,
      channelId: channel.id,
      actorInstanceId: instanceId,
      content: args.content,
      postedAt: message.createdAt ?? null,
    });

    // 公开结论与完工回执合并为同一条群消息：复用 notify_agent join 报告的审计与
    // ACK/drain 副作用，但不再创建第二条消息，也不唤醒目标执行 turn。
    if (args.completion && teamId && completionMainId) {
      const completionType = 'answer' as const;
      const completionStage = args.completion.stage ?? 'process';
      await this.writeJoinAuditReceipt({
        messageId: message.id,
        taskId: effTaskId,
        teamId,
        fromInstanceId: instanceId,
        toInstanceId: completionMainId,
        content: args.content,
        issueId: null,
      });
      await this.ackAndDrain({
        teamId,
        mainMemberId: completionMainId,
        reporterInstanceId: instanceId,
        text: args.content,
        messageId: message.id,
      });
      return {
        messageId: message.id,
        channelId: channel.id,
        attachment: attachment ?? null,
        completion: {
          targetInstanceId: completionMainId,
          type: completionType,
          stage: completionStage,
          reason: 'join-pending',
        },
      };
    }

    // group_post 为「通知/留痕」语义：@ 提及只落库（mentions 列）+ 频道广播，永不自动唤醒。
    // 2026-09-16 移除多 @ 自动触发：派发携带原文，平台无法理解「请开发修复、测试待命」，
    // 待命者照样被唤醒开工（实测一条 @3 人消息重发 10+ 次、测试-1 被唤醒 45 次）。
    // 需唤醒某人请显式调 vteam_notify_agent（可逐个/按依赖顺序）——勿恢复此自动触发。

    return {
      messageId: message.id,
      channelId: channel.id,
      attachment: attachment ?? null,
    };
  }

  /**
   * is_0000000015：解析 group_post content 中被 @ 的团队实例（按实例别名/agent 名称
   * 前缀匹配 `@<名称>`），返回 mentions（落库形状，对齐 notify_agent）与被提及实例 id。
   * 无 @ 命中 → { mentions: null, mentionedInstances: [] }（不触发分派）。
   */
  private async parseGroupPostMentions(
    taskId: string,
    content: string,
  ): Promise<{
    mentions: Array<{
      type: 'agent';
      instanceId: string;
      agentId: string;
      name: string;
    }> | null;
    mentionedInstances: string[];
  }> {
    if (!content || !content.includes('@')) {
      return { mentions: null, mentionedInstances: [] };
    }
    const mentionTeamId = await this.teamIdOfTask(taskId);
    const teamRows = mentionTeamId
      ? await this.prisma.teamMember.findMany({
          where: { teamId: mentionTeamId },
          select: {
            id: true,
            agentId: true,
            alias: true,
            agent: { select: { name: true } },
          },
        })
      : [];
    const mentionedInstances: string[] = [];
    const mentions: Array<{
      type: 'agent';
      instanceId: string;
      agentId: string;
      name: string;
    }> = [];
    for (const row of teamRows) {
      const name = row.alias ?? row.agent.name;
      if (!name) continue;
      const atName = `@${name}`;
      const boundaryAfter = content.length;
      const idx = content.indexOf(atName);
      const hit =
        idx >= 0 &&
        (idx + atName.length >= boundaryAfter ||
          /[\s,，。；;:：!！?？]/.test(content[idx + atName.length] ?? ''));
      if (!hit) continue;
      if (!mentionedInstances.includes(row.id)) {
        mentionedInstances.push(row.id);
        mentions.push({
          type: 'agent',
          instanceId: row.id,
          agentId: row.agentId,
          name,
        });
      }
    }
    if (content.includes('@all')) {
      (mentions as unknown as Array<{ type: string }>).push({
        type: 'all',
      } as unknown as {
        type: 'agent';
        instanceId: string;
        agentId: string;
        name: string;
      });
    }
    try {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      if (task?.teamId) {
        const members = await this.prisma.teamUserMember.findMany({
          where: { teamId: task.teamId },
          select: {
            user: { select: { id: true, username: true, displayName: true } },
          },
        });
        const hasDynamic = ['@user', '@me', '@当前用户', '@here', '@用户'].some(
          (t) => content.includes(t),
        );
        if (hasDynamic) {
          for (const m of members) {
            if (
              !(
                mentions as unknown as Array<{ type: string; userId: string }>
              ).some((x) => x.userId === m.user.id)
            ) {
              (
                mentions as unknown as Array<{ type: string; userId: string }>
              ).push({ type: 'user', userId: m.user.id });
            }
          }
        } else {
          for (const m of members) {
            const names = [m.user.username, m.user.displayName].filter(
              Boolean,
            ) as string[];
            for (const n of names) {
              const atN = `@${n}`;
              const idx = content.indexOf(atN);
              const hit =
                idx >= 0 &&
                (idx + atN.length >= content.length ||
                  /[\s,，。；;:：!！?？]/.test(
                    content[idx + atN.length] ?? '',
                  ));
              if (hit) {
                (
                  mentions as unknown as Array<{ type: string; userId: string }>
                ).push({ type: 'user', userId: m.user.id });
                break;
              }
            }
          }
        }
      }
    } catch {}
    return {
      mentions:
        mentions.length > 0
          ? (mentions as unknown as Array<{
              type: 'agent';
              instanceId: string;
              agentId: string;
              name: string;
            }>)
          : null,
      mentionedInstances,
    };
  }

  /**
   * FR-13：notify_agent——向任务内的另一个实例定向发送消息并触发其执行（agent 互 @）。
   * 触发语义：目标按 targetInstanceId（@开发者-2 必须命中开发者-2 实例，不再取
   * 同 agent 首个实例）。
   * 显示语义（对齐 group_post 普通消息）：消息是**发送者**的发言（@目标）——落库
   * senderId=发送者 agent id（从 selfInstanceId 实例行解析，兼容 agent id 直传）、
   * senderInstanceId=selfInstanceId；mentions 含目标实例（instanceId+agentId+name）
   * 仅表示 @ 归属，目标实例被 dispatchAgentMention 触发。
   * 1. 归属校验（selfInstanceId 与 session.teamMemberId 一致）+ 定位任务群聊频道（对齐 groupPost）。
   * 2. 目标实例校验 + 主 Agent 路由门（403 硬拦，不落库不广播）。
   * 3. kind 归一 + forceReason 提取 → 节流门 → issue 锁：任一拦截直接返回
   *    triggered:false + reason（notify-dedup 起拦截路径不落库不广播，
   *    messageId:null；调用方禁止重发）。
   * 4. 内容幂等探针（A2）：窗口内同对同文已有行 → 复用既有 messageId，
   *    reason=dedup，不新建行。
   * 5. 落库一条 agent 消息（sender=发送者、@目标；内容已带目标 mention 时
   *    不再补前缀）→ 广播 chat.message.new（先落库后广播）。
   * 6. 调 WorkerDispatcher.dispatchAgentMention 触发目标实例的 dispatch 全链路
   *    （assignWorker → createSession/bind → execute → 回复经 task.completed 回流群聊）。
   *    任务维度传 taskId；团队维度（无任务）传 teamId 直走团队路径（会话即建即得）。
   *    统一返回契约（plan-review todo 3，见 NotifyAgentResult）：
   *    {triggered, reason: ok|duplicate|dedup|throttled|join-pending,
   *    origMessageId?, messageId: string|null, issueBound}（+既有 channelId/targetInstanceId）——
   *    成功 triggered=true+reason=ok；子 Agent 回执（answer、目标为主 Agent）
   *    triggered=false+reason=join-pending（消息已落库已广播、回执照记，
   *    只是本次调用不在主 Agent 上开执行 turn，主 Agent 只由 drain 唤醒
   *    或 question/help 打断）；被节流 triggered=false+reason=throttled+messageId=null
   *    （内部 pair_limit|task_budget 在此收敛，不再透出）；issueId 缺省 →
   *    issueBound=false（hint，不硬拦），透传时 issueBound=true 并经 dispatchAgentMention
   *    带给执行链路（todo 4 消费 issue 锁/去重）。
   * 目标实例无会话 → dispatchAgentMention 抛错 → 工具调用返回错误（模型可见）。
   */
  async notifyAgent(
    ctx: PlatformMcpContext,
    input: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      targetInstanceId: string;
      content: string;
      /** 可选 issue 绑定（派活归属 issue；缺省不硬拦，返回 issueBound:false 提醒）。 */
      issueId?: string;
      /**
       * 消息类型（reply-join 矩阵）：answer=执行答复/进度；question=子 Agent 反向提问；
       * help=子 Agent 求助。缺省 answer。answer（不限 stage）即清账 drain 检查；
       * question/help 立即唤醒主 Agent（不计入 fan-out 计数）。
       */
      type?: string;
      /**
       * 执行阶段（reply-join 矩阵）：process=执行进行中；end=已完工。
       * 缺省 process。stage 只影响文案/归因强度，不再决定是否清账——任何 answer
       * 都证明子 Agent 存活干活，计入收敛（旧逻辑仅 end 清账导致 drain 永不到）。
       */
      stage?: string;
      /**
       * 派发 kind（todo5 节流豁免）：
       * wake/round-notify 为内部派发，免 pair/task 节流预算（预算只约束外部派发）；
       * 缺省按外部派发计预算。
       */
      kind?: string;
      /** 强行绕过 issue 锁（须同时给非空 forceReason，否则仍被拦）。 */
      force?: boolean;
      /** force 绕过的原因（落回执行 forceReason 列）。 */
      forceReason?: string;
      /**
       * 一等「更正」语义（批次 A2，me_0000000238）：本次派发是「对我此前发给同一
       * 目标的在途派发的更正」。为 true 时不被内容去重（dedup）吞掉，新消息正文
       * 引用原派发 messageId（返回 origMessageId）并以本条为准。
       *
       * **不是 force**：force 是「审计留痕地强行绕过门禁」（须给非空 forceReason），
       * supersede 不绕过任何门禁——路由 403 / 节流 / issue 锁一律照旧
       * （me_0000000238 的死路正因 force 败给 dedup 而非缺审计豁免）。
       */
      supersede?: boolean;
      /** 回执超时分钟数（缺省 30，与 RECEIPT_TIMEOUT_DEFAULT_MIN 同源；范围 1-1440；仅 execution 派发记账并排平台自动催办）。 */
      receiptTimeoutMin?: number;
    },
  ): Promise<NotifyAgentResult> {
    const exec = await this.resolveExecContext(ctx, input);
    // resolveExecContext 已把省略/mbr_ 身份归一为当前团队的真实席位；后续 sender、
    // mentions、镜像与派发必须统一使用它，不能再用原始可选参数（undefined 会触发
    // Prisma where.id=undefined，团队维度自动改走任务维度时尤其致命）。
    const args = { ...input, selfInstanceId: exec.callerId };
    const isTeam = exec.kind === 'team';
    // 入口维度的团队 id（收窄后落地）：批次 A3 要在**运行期**换维度，而判别联合的
    // 收窄只在 const 布尔别名上成立——故先把值取出来，改道只动 eff* 变量。
    const execTeamId: string | null = isTeam ? exec.teamId : null;
    // eff* = **实际派发**维度：A3 把团队维度改写成任务维度后 effIsTeam=false。
    let effIsTeam = isTeam;
    let effTaskId: string | null = isTeam ? null : exec.taskId;
    const channel = isTeam
      ? await this.findTeamGroupChannel(execTeamId as string)
      : await this.findGroupChannelForTask(effTaskId as string);
    if (!channel) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
        message: '任务群聊频道不存在',
      });
    }
    // 目标实例行（agentId/alias/name）——@ 目标、消息 sender/mentions 归属依据。
    // 双维度统一查团队成员表（TeamMember）：任务维度经任务归属团队界定。
    const notifyTeamId = isTeam
      ? execTeamId
      : await this.teamIdOfTask(effTaskId as string);
    const targetInstance = notifyTeamId
      ? await this.prisma.teamMember.findFirst({
          where: {
            id: args.targetInstanceId,
            teamId: notifyTeamId,
          },
          select: {
            agentId: true,
            alias: true,
            agent: { select: { id: true, name: true } },
          },
        })
      : null;
    if (!targetInstance) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: `目标实例 ${args.targetInstanceId} 不存在或不在任务团队`,
      });
    }
    // 批次 A1：目标活会话状态探针（每次调用只查一次，读错 fail-open 回 null）。
    // 口径与平台其余部分一致：团队会话行 = (teamId, teamMemberId) 的 task_id 为空行
    // （SessionLifecycleService.ensureTeamSession 与 worker-dispatcher 的
    // dispatchForTeamTarget 都按 uk_sessions_team_member = teamId|teamMemberId 解析它）。
    let sessionStatusCache: string | null | undefined;
    const probeSessionStatus = async (): Promise<string | null> => {
      if (sessionStatusCache === undefined) {
        sessionStatusCache = await this.resolveTargetSessionStatus(
          notifyTeamId,
          args.targetInstanceId,
        );
      }
      return sessionStatusCache;
    };
    // 主 Agent 路由门（落库前硬拦：本块之后才 create message + broadcast）。
    // 主 Agent 可通知任何人；任何人可通知主 Agent；非主成员之间互通知
    // （含 self-notify）一律 403，被拦方请先通知主 Agent 由其中转。
    // 主身份唯一依据 team.mainAgentMemberId。
    if (args.selfInstanceId === args.targetInstanceId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
        message: '不能通知自己；需要协作请通知主 Agent 由其中转',
      });
    }
    // reply-join 抑制分支复用（dispatch 前判定 sub→main answer 时不再查一次 team）。
    let routingMainId: string | null = null;
    if (notifyTeamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: notifyTeamId },
        select: { mainAgentMemberId: true },
      });
      routingMainId =
        (team as { mainAgentMemberId?: string | null } | null)
          ?.mainAgentMemberId ?? null;
      if (!routingMainId) {
        this.logger.warn(
          `[mcp] notify_agent 团队 ${notifyTeamId} 未绑定主成员，路由门 fail-open 放行 from=${args.selfInstanceId} to=${args.targetInstanceId}`,
        );
      } else if (
        exec.callerId !== routingMainId &&
        args.targetInstanceId !== routingMainId
      ) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
          message: `仅主 Agent（${routingMainId}）可向其他成员派发；请先通知主 Agent 由其中转`,
        });
      }
    }
    const targetAgentId = targetInstance.agentId;
    const targetName =
      targetInstance.alias ?? targetInstance.agent.name ?? targetAgentId;
    // B：内容已以目标 mention 开头时不再补前缀（防 `@名 @名 …` 双 @ 显示）。
    // 批次 A2：mention 前缀与正文拆开——更正标记要插在「@目标」之后、正文之前，
    // 而内容去重探针要比对**不含标记**的原文（否则去重窗口内永远命中不了）。
    const mentionPrefix = startsWithTargetMention(args.content, targetName)
      ? ''
      : `@${targetName} `;
    const text = `${mentionPrefix}${args.content}`;
    // kind 归一 + force 审计原因提前：后续所有门禁共用（落库前判定）。
    const kind: DispatchExecutionKind =
      !args.kind || args.kind === 'execution'
        ? 'execution'
        : args.kind === 'review'
          ? 'review'
          : args.kind === 'nudge'
            ? 'nudge'
            : 'wake';
    const forceReason =
      args.force === true &&
      typeof args.forceReason === 'string' &&
      args.forceReason.trim()
        ? args.forceReason.trim()
        : null;

    // 双维度触发：任务维度按 taskId 触发执行；团队维度（无任务）按 teamId 经
    // 团队路径触发（ensureTeamSession 即建即得，会话缺失即建，不静默跳过）。
    // @ storm 熔断（仅 agent-originated）：滑动窗口节流——被拦直接返回
    // triggered:false + reason（notify-dedup 起：拦截路径不落库不广播，
    // messageId:null；调用方凭 reason 决策，禁止重发）。
    // notify_agent 为单显式目标，内容含 @all 也不展开 fan-out（仅触发 targetInstanceId）。
    // 团队维度节流键取 team:<teamId> 命名空间（与 t_ 任务键永不碰撞）。
    // todo5 豁免：内部 wake/round-notify 不咨询不记账（pair/task 预算只约束外部派发）。
    const throttleKey = isTeam ? `team:${execTeamId}` : (effTaskId as string);
    const throttleExempt = isThrottleExemptKind(args.kind);
    const decision: MentionThrottleDecision = throttleExempt
      ? { allow: true }
      : this.mentionThrottle.shouldDispatch({
          taskId: throttleKey,
          fromInstanceId: args.selfInstanceId,
          toInstanceId: args.targetInstanceId,
          now: Date.now(),
        });
    if (!decision.allow) {
      this.logger.warn(
        `[mcp] notify_agent 触发被节流 task=${throttleKey} from=${args.selfInstanceId} to=${args.targetInstanceId} reason=${decision.reason}（未发布）`,
      );
      return {
        messageId: null,
        channelId: channel.id,
        targetInstanceId: args.targetInstanceId,
        triggered: false,
        reason: 'throttled',
        hint: NOTIFY_NOT_PUBLISHED_HINT,
        issueBound: !!args.issueId,
        claimed: false,
        sessionStatus: await probeSessionStatus(),
      };
    }
    // 主 agent 门禁：团队当前任务非进行中 → 定向派活关闭（目标非主即拦）。
    // 开门前只允许与主 agent 沟通；子 agent 向上汇报（target=主）永远放行。
    // mainMemberId 缺失/判定异常 → fail-open 放行（避免未配置团队被砖）。
    //
    // 批次 A3（me_0000000236）：此门此前是**死路**——拦截提示只让调用方「去创建任务」，
    // 而线上真实场景是任务**已经存在**（pending_review 等非进行中态）且状态机不允许
    // 回退到 in_progress（409），照提示走只会造出第二个任务、依然派不出去。故：
    // ① 团队有 currentTaskId → 自动改走**任务维度**重派（同一调用、同一目标、同一
    //    频道；改道发生在落库之前 ⇒ 库里只会有一条消息，不会双发）；
    // ② 团队没有 currentTaskId → 保持拦截，但提示换成真能走的下一步（点明任务维度）。
    let channelSwitched: 'task' | undefined;
    let channelSwitchReason: 'no-active-task' | undefined;
    if (isTeam && execTeamId) {
      let teamGateClosed = false;
      try {
        const gateMain = await this.mainMemberOfTeam(execTeamId);
        if (gateMain && args.targetInstanceId !== gateMain) {
          teamGateClosed = !(await this.isTeamFanOutOpen(execTeamId));
        }
      } catch (err) {
        this.logger.warn(
          `[mcp] notify_agent 主 agent 门禁检查失败 team=${execTeamId}（fail-open 放行）: ${(err as Error)?.message ?? err}`,
        );
      }
      if (teamGateClosed) {
        const currentTaskId = await this.currentTaskIdOfTeam(execTeamId);
        const switchable = currentTaskId
          ? await this.canSwitchToTaskDimension(execTeamId, currentTaskId)
          : false;
        if (switchable && currentTaskId) {
          effIsTeam = false;
          effTaskId = currentTaskId;
          channelSwitched = 'task';
          channelSwitchReason = 'no-active-task';
          this.logger.warn(
            `[mcp] notify_agent 团队维度被 no-active-task 拦，自动改走任务维度重派 team=${execTeamId} task=${currentTaskId} from=${args.selfInstanceId} to=${args.targetInstanceId}`,
          );
        } else {
          this.logger.warn(
            `[mcp] notify_agent 主 agent 门禁拦截 team=${execTeamId} from=${args.selfInstanceId} to=${args.targetInstanceId}（未发布）`,
          );
          return {
            messageId: null,
            channelId: channel.id,
            targetInstanceId: args.targetInstanceId,
            triggered: false,
            reason: 'no-active-task',
            hint: buildNoActiveTaskHint(currentTaskId),
            issueBound: !!args.issueId,
            claimed: false,
            sessionStatus: await probeSessionStatus(),
          };
        }
      }
    }
    if (args.issueId) {
      const issueGate = await this.checkIssueDispatchAllowed(
        args.issueId,
        args.targetInstanceId,
      );
      if (!issueGate.allowed && !forceReason) {
        this.logger.warn(
          `[mcp] notify_agent issue 锁拦截 issue=${args.issueId} to=${args.targetInstanceId}（未发布）`,
        );
        // ③ 被拦必须留痕：写 issue_activities(action=dispatch_blocked)，窗口内第 2 次
        // 触发一次 system 升级提示（原先只有一条 warn，平台无感知 → 死锁无人发现）。
        await this.recordIssueGateBlock(
          args.issueId,
          args.targetInstanceId,
          args.selfInstanceId,
          channel.id,
        );
        // is_5：duplicate 必须回显既有在途消息 id（messageId = origMessageId），
        // 调用方凭此确认“已送达”，禁止裸 reason:'duplicate' + messageId:null 静默吞派发。
        const existingMessageId = issueGate.origMessageId ?? null;
        return {
          messageId: existingMessageId,
          channelId: channel.id,
          targetInstanceId: args.targetInstanceId,
          triggered: false,
          reason: 'duplicate',
          ...(issueGate.origMessageId
            ? { origMessageId: issueGate.origMessageId }
            : {}),
          hint: NOTIFY_NOT_PUBLISHED_HINT,
          issueBound: true,
          claimed: false,
          sessionStatus: await probeSessionStatus(),
        };
      }
    }
    // A2 内容幂等：窗口内同发送者→同目标已有同归一化正文行时复用其
    // messageId，不新建行、不重触发。读错 fail-open（告警后继续落库）。
    //
    // 批次 A2（me_0000000238）：supersede=true 且**确有**在途派发可替换时，
    // 本门不再吞掉本次派发——新消息正文引用原派发 messageId 并以本条为准。
    // 只放宽这一道门：路由 403 / 节流 / issue 锁 / 计划哈希门 / 评审三元组门照旧
    // （supersede 不是 force，不给审计豁免；me_0000000238 的死路正因 force 败给
    // dedup，而不是缺一次审计豁免）。没有可替换的在途派发时，supersede 退化为
    // 普通派发（去重门照旧生效，防双发）。
    let supersededMessageId: string | null = null;
    if (args.supersede === true) {
      supersededMessageId = await this.findInFlightDispatchTo(
        channel.id,
        args.selfInstanceId,
        args.targetInstanceId,
      );
    }
    if (!supersededMessageId) {
      const dedupHit = await this.findRecentIdenticalNotify(
        channel.id,
        args.selfInstanceId,
        text,
      );
      if (dedupHit) {
        this.logger.warn(
          `[mcp] notify_agent 内容幂等命中 from=${args.selfInstanceId} to=${args.targetInstanceId} reuse=${dedupHit}（未新建行）`,
        );
        return {
          messageId: dedupHit,
          channelId: channel.id,
          targetInstanceId: args.targetInstanceId,
          triggered: false,
          reason: 'dedup',
          hint: NOTIFY_NOT_PUBLISHED_HINT,
          issueBound: !!args.issueId,
          claimed: false,
          sessionStatus: await probeSessionStatus(),
        };
      }
    }
    const senderAgentId =
      effIsTeam && execTeamId
        ? await this.resolveTeamSenderAgentId(execTeamId, exec.callerId)
        : await this.resolveSenderAgentId(
            effTaskId as string,
            args.selfInstanceId,
          );
    const senderMember = notifyTeamId
      ? await this.prisma.teamMember.findFirst({
          where: { id: args.selfInstanceId, teamId: notifyTeamId },
          select: { alias: true, agent: { select: { name: true } } },
        })
      : null;
    const senderName =
      senderMember?.alias ?? senderMember?.agent?.name ?? args.selfInstanceId;
    // 批次 A2：更正派发的**可见正文**——更正标记插在「@目标」之后、正文之前，
    // 目标 agent 读到的就是这段文字（它必须知道上一条已作废，否则两条指令并存）。
    const finalText = supersededMessageId
      ? `${mentionPrefix}${buildSupersedeMarker(supersededMessageId)}${args.content}`
      : text;
    const message = await this.prisma.message.create({
      data: {
        id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
        channelId: channel.id,
        senderType: SENDER_TYPE.agent,
        senderId: senderAgentId,
        senderInstanceId: args.selfInstanceId,
        content: { text: finalText, parts: [] } as Prisma.InputJsonValue,
        mentions: [
          {
            type: 'agent',
            instanceId: args.targetInstanceId,
            agentId: targetAgentId,
            name: targetName,
          },
        ] as Prisma.InputJsonValue,
        status: MESSAGE_STATUS.sent,
      },
    });

    await this.realtime.broadcast(
      EVENT_TYPES.CHAT_MESSAGE_NEW,
      { message: this.toMessageDto(message) },
      { type: 'channel', id: channel.id },
    );

    // ---- reply-join 行为矩阵（type/stage）：type/stage 提前解析，
    // sub→main 的 answer 报告走 join 抑制分支（teamMainId 复用路由门已解析值，不再查库）。
    // 子 Agent 回执（answer、任意 stage、任意 kind）永不在主 Agent 上开执行 turn：
    // 每条报告都派发执行会把主会话置忙，drain 计时到期时 busy-veto 合法跳过，
    // 主 Agent 永远等不到收敛唤醒。主 Agent 的 turn 只来自 drain 唤醒或显式 question/help。
    const notifyType: string = args.type ?? NOTIFY_TYPE.answer;
    const notifyStage: string = args.stage ?? NOTIFY_STAGE.process;
    const teamMainId: string | null = notifyTeamId ? routingMainId : null;
    const isJoinReport =
      !!teamMainId &&
      args.selfInstanceId !== teamMainId &&
      args.targetInstanceId === teamMainId &&
      notifyType === NOTIFY_TYPE.answer;
    if (notifyTeamId && !teamMainId && notifyType === NOTIFY_TYPE.answer) {
      this.logger.warn(
        `[mcp] notify_agent join 抑制 fail-open：团队 ${notifyTeamId} 无主成员可判定归属，按普通派发 from=${args.selfInstanceId} to=${args.targetInstanceId}`,
      );
    }
    // 成员私聊镜像必须**先于派发**落库：派发可能失败，但「主 Agent 发给成员了什么」
    // 是已经发生的协调事实，不能因此从成员私聊里消失。镜像失败只告警，不阻断派发。
    if (!isJoinReport) {
      try {
        const targetSeat = await (this.prisma as any).teamMember.findUnique({
          where: { id: args.targetInstanceId },
          select: { memberId: true, teamId: true, agentId: true },
        });
        const targetTeamId = execTeamId ?? targetSeat?.teamId ?? '';
        // 优先按「团队 × 席位」精确定位，兼容 member_id 为空的存量私聊；
        // soft-delete 的精确频道先复活，避免撞 uk_channels_team_member。
        let privateChannel = targetTeamId
          ? await (this.prisma as any).chatChannel.findFirst({
              where: {
                teamId: targetTeamId,
                teamMemberId: args.targetInstanceId,
                type: 'private',
              },
              orderBy: { createdAt: 'asc' },
              select: { id: true, deletedAt: true },
            })
          : null;
        if (privateChannel?.deletedAt) {
          const revived = await (this.prisma as any).chatChannel.update({
            where: { id: privateChannel.id },
            data: { deletedAt: null },
            select: { id: true },
          });
          privateChannel = revived;
        }
        if (!privateChannel && targetSeat?.memberId) {
          privateChannel = await (this.prisma as any).chatChannel.findFirst({
            where: {
              memberId: targetSeat.memberId,
              type: 'private',
              deletedAt: null,
            },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
        }
        // 目标席位尚无私聊频道时，派发前先创建。否则成员历史合并不到主 Agent 的
        // 派发文本，worker 的群聊流式事件也会因无 private 频道被跳过（表现为一次性
        // 出结果）。唯一键并发创建按 P2002 收敛到已存在频道。
        if (!privateChannel && targetTeamId && targetSeat?.agentId) {
          try {
            const created = await (this.prisma as any).chatChannel.create({
              data: {
                id: await this.idGen.nextId(CHANNEL_ID_PREFIX),
                type: CHANNEL_TYPE.private,
                teamId: targetTeamId,
                teamMemberId: args.targetInstanceId,
                memberId: targetSeat.memberId ?? null,
                agentId: targetSeat.agentId,
                taskId: null,
              },
              select: { id: true },
            });
            privateChannel = created;
          } catch (err) {
            if ((err as { code?: string })?.code !== 'P2002') throw err;
            privateChannel = await (this.prisma as any).chatChannel.findFirst({
              where: {
                teamId: targetTeamId,
                teamMemberId: args.targetInstanceId,
                type: 'private',
              },
              orderBy: { createdAt: 'asc' },
              select: { id: true },
            });
          }
        }
        if (privateChannel) {
          const senderAgentId = await this.resolveTeamSenderAgentId(
            targetTeamId,
            args.selfInstanceId,
          );
          const mirrored = await (this.prisma as any).message.create({
            data: {
              id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
              channelId: privateChannel.id,
              taskId: effTaskId,
              senderType: SENDER_TYPE.agent,
              senderId: senderAgentId,
              senderInstanceId: args.selfInstanceId,
              content: { text: args.content, parts: [] },
              mentions: null,
              status: MESSAGE_STATUS.sent,
            },
          });
          await this.realtime.broadcast(
            EVENT_TYPES.CHAT_MESSAGE_NEW,
            { message: this.toMessageDto(mirrored) },
            { type: 'channel', id: privateChannel.id },
          );
        }
      } catch (err) {
        this.logger.warn(
          `[mcp] notify_agent 私聊镜像失败（不阻断派发） to=${args.targetInstanceId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // join 抑制分支跳过：在主 Agent 上不开执行 turn（消息已落库已广播，回执照记）。
    const dispatchText = finalText;
    if (!isJoinReport) {
      if (effIsTeam && execTeamId) {
        await this.workerDispatcher.dispatchAgentMention({
          teamId: execTeamId,
          channelId: channel.id,
          text: dispatchText,
          targetInstanceId: args.targetInstanceId,
          ...(args.issueId ? { issueId: args.issueId } : {}),
          kind,
        });
      } else {
        await this.workerDispatcher.dispatchAgentMention({
          taskId: effTaskId as string,
          channelId: channel.id,
          text: dispatchText,
          targetInstanceId: args.targetInstanceId,
          ...(args.issueId ? { issueId: args.issueId } : {}),
          kind,
        });
      }
    }
    if (kind === 'execution') {
      if (isJoinReport) {
        // join 报告行审计记账（v1.0.3 D4/D5）：sub→main 回执照落，但落库即 acked
        //（纯审计）——不 pending、不排自动催办、不入 fan-out pending 计数、
        // 不参与到期扫描与 settledHook 错误轴向（from=sub）的幽灵 drain。
        // 否则主 Agent 的收敛计数被 join 行污染：settle/drain 既等不到它的 ack
        // 路径，又必须等它过期才收敛。
        await this.writeJoinAuditReceipt({
          messageId: message.id,
          taskId: effTaskId,
          teamId: notifyTeamId,
          fromInstanceId: args.selfInstanceId,
          toInstanceId: args.targetInstanceId,
          content: args.content,
          issueId: args.issueId ?? null,
        });
      } else {
        await this.scheduleReceiptNudge({
          messageId: message.id,
          channelId: channel.id,
          taskId: effTaskId,
          teamId: notifyTeamId,
          fromInstanceId: args.selfInstanceId,
          toInstanceId: args.targetInstanceId,
          assigneeName: targetName,
          fromName: senderName,
          content: args.content,
          // 批次 A2：更正派发按**实际派发的正文**（含更正标记）组回执去重键——
          // 否则同正文重发会撞上原派发的去重键、更正这条消息自己没有回执行
          // （账本记的还是那条已被替换的旧派发）。summary 仍用原文，不带标记。
          ...(supersededMessageId ? { dedupContent: finalText } : {}),
          issueId: args.issueId ?? null,
          receiptTimeoutMin: args.receiptTimeoutMin,
        });
      }
    }

    // 批次 A4：supersede 的旧派发销账。放在新回执行落库**之后**——结账会触发
    // settled hook（drain 重查），先结后建会让 pending 短暂归零 ⇒ 主 Agent 被误唤醒。
    if (supersededMessageId) {
      await this.settleSupersededReceipt({
        messageId: supersededMessageId,
        teamId: notifyTeamId,
      });
    }
    // 批次 A4：主 Agent 在本频道发言 ⇒ 它收到的 question/help 回执行结账
    // （me_0000000061：主 Agent 已应答，账本却一直 pending ⇒ 平台反过去催它）。
    // 判据在 receipts 服务内部（发言者必须是该团队主 Agent），这里只负责触发；
    // 结账是补偿动作，失败只 warn，绝不阻断派发。
    if (this.receipts && notifyTeamId) {
      try {
        await this.receipts.settleQuestionReceiptsAfterMainPost({
          teamId: notifyTeamId,
          channelId: channel.id,
          actorInstanceId: args.selfInstanceId,
          postedAt: message.createdAt ?? null,
        });
      } catch (err) {
        this.logger.warn(
          `[mcp] 主 Agent 应答结账失败（不阻断派发）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (teamMainId && args.selfInstanceId !== teamMainId) {
      await this.handleNotifyMatrix({
        notifyType,
        notifyStage,
        isTeam: effIsTeam,
        effTaskId,
        notifyTeamId,
        mainMemberId: teamMainId,
        reporterInstanceId: args.selfInstanceId,
        text: finalText,
        kind,
        messageId: message.id,
      });
    }

    if (isJoinReport) {
      return {
        messageId: message.id,
        channelId: channel.id,
        targetInstanceId: args.targetInstanceId,
        triggered: false,
        reason: 'join-pending',
        hint: JOIN_PENDING_HINT,
        issueBound: !!args.issueId,
        // join 抑制 = 本次**没有**在主 Agent 上开执行 turn ⇒ 目标没开工，claimed 恒 false。
        claimed: false,
        sessionStatus: await probeSessionStatus(),
        ...(supersededMessageId
          ? { superseded: true, origMessageId: supersededMessageId }
          : {}),
        ...(channelSwitched ? { channelSwitched, channelSwitchReason } : {}),
      };
    }
    // 批次 A1：claimed = 平台已受理 **且** 目标有可消费的活会话（failed/archived 不消费）。
    const sessionStatus = await probeSessionStatus();
    return {
      messageId: message.id,
      channelId: channel.id,
      targetInstanceId: args.targetInstanceId,
      triggered: true,
      reason: 'ok',
      issueBound: !!args.issueId,
      claimed: isClaimableSessionStatus(sessionStatus),
      sessionStatus,
      ...(supersededMessageId
        ? { superseded: true, origMessageId: supersededMessageId }
        : {}),
      ...(channelSwitched ? { channelSwitched, channelSwitchReason } : {}),
    };
  }

  /**
   * reply-join 行为矩阵（notify_agent type/stage）。
   *
   * | type | stage | behavior |
   * |---|---|---|
   * | answer | any | 持久化 + ACK 该子 Agent 待回执 → drain 检查（不直接唤醒） |
   * | question | any | 立即唤醒主 Agent（interrupt）；不计入 fan-out |
   * | help | any | 立即唤醒主 Agent（interrupt）；不计入 fan-out |
   *
   * 主 Agent 身份 = team.mainAgentMemberId（notifyTeamId 已知时）。
   * 唤醒走 dispatchAgentMention kind:'wake'（免 throttle / 免计划门禁 / 不记账）。
   */
  private async handleNotifyMatrix(input: {
    notifyType: string;
    notifyStage: string;
    isTeam: boolean;
    effTaskId: string | null;
    notifyTeamId: string | null;
    /** 团队主成员 id（fan-out drain 计数/唤醒依据）。 */
    mainMemberId: string;
    /** 当前报告的子 Agent 实例 id（从 MAIN 到 SUB 的回执清账方）。 */
    reporterInstanceId: string;
    text: string;
    kind: DispatchExecutionKind;
    /** 回执落库后的群聊消息 id（截断时据此定位全文，缺陷 3）。 */
    messageId?: string | null;
  }): Promise<void> {
    // question/help → 立即唤醒主 Agent（不计入 fan-out 计数）
    if (
      input.notifyType === NOTIFY_TYPE.question ||
      input.notifyType === NOTIFY_TYPE.help
    ) {
      await this.wakeMainAgent({
        isTeam: input.isTeam,
        taskId: input.effTaskId,
        teamId: input.notifyTeamId,
        callerInstanceId: input.reporterInstanceId,
        reason: input.notifyType === NOTIFY_TYPE.question ? 'question' : 'help',
        text: input.text,
        messageId: input.messageId,
      });
      return;
    }
    // answer（不限 stage）→ ACK 该子 Agent 的待回执 + drain 检查。
    // stage 只表强度（process=进行中/end=已完工），不决定清账：任何 answer 都证明
    // 子 Agent 存活干活，计入收敛；唤醒仍只在 pending==0 全收敛时（fan-out 语义不变）。
    // 旧逻辑仅 end 清账 → 无 stage 的完工汇报永不清账，drain 永不到，主 Agent 永久停放。
    if (input.notifyType === NOTIFY_TYPE.answer) {
      await this.ackAndDrain({
        teamId: input.notifyTeamId,
        mainMemberId: input.mainMemberId,
        reporterInstanceId: input.reporterInstanceId,
        text: input.text,
        messageId: input.messageId,
      });
    }
    // question/help 已在上方立即唤醒返回；answer 的持久化由调用方完成，此处无额外动作
  }

  /**
   * ACK 子 Agent 的待回执并触发 fan-out drain 检查。
   * 幂等：ackPendingFor 内部 ack() 保证 double-ack = no-op。
   * 并发安全：drain 检查 + 唤醒经 claim 机制保证恰好一次。
   *
   * 回执方向固定为 MAIN→REPORTER（主 Agent 派发给子 Agent 的待回执）；
   * 清账该子 Agent 后按 MAIN 剩余 pending 判收敛。
   */
  private async ackAndDrain(input: {
    teamId: string | null;
    mainMemberId: string;
    reporterInstanceId: string;
    text: string;
    /** 回执落库后的群聊消息 id（截断时据此定位全文，缺陷 3）。 */
    messageId?: string | null;
  }): Promise<void> {
    if (!input.teamId || !this.receipts) {
      return;
    }
    try {
      await this.receipts.ackPendingFor({
        fromInstanceId: input.mainMemberId,
        toInstanceId: input.reporterInstanceId,
        teamId: input.teamId,
      });
    } catch (err) {
      this.logger.warn(
        `[mcp] ackPendingFor 失败 main=${input.mainMemberId} sub=${input.reporterInstanceId}（不阻断派发）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await this.checkAndDrainFanOut({
      teamId: input.teamId,
      mainMemberId: input.mainMemberId,
      text: input.text,
      messageId: input.messageId,
    });
  }

  /**
   * fan-out drain 检查：主 Agent 所有子 Agent 均已回执（pending==0）→ 唤醒主 Agent 一次。
   *
   * 并发安全（防 double-wake）机制：
   * 1. debounce token（内存 Map<teamId, {timer, generation}>）：
   *    同一 team 的并发 ack 共享一个短窗口（DRAIN_DEBOUNCE_MS），窗口内只排一个 timer。
   * 2. atomic claim（内存 Set<teamId>）：timer 到期时先 claim（Set.add 返回 true 才执行），
   *    未 claim 成功的并发 timer 直接退出。
   * 3. busy-veto：claim 成功后检查主会话是否 pending/running/executing，
   *    若忙则跳过本次唤醒（下次 ack 或 receipt_nudge 会再触发）。
   *
   * 已知局限：v1 单副本，claim/debounce 均为进程内；多副本需分布式锁（未来）。
   */
  private readonly drainTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; generation: number }
  >();
  private readonly drainClaims = new Set<string>();
  private readonly DRAIN_DEBOUNCE_MS = 200;

  private async checkAndDrainFanOut(input: {
    teamId: string;
    mainMemberId: string;
    text: string;
    /** 回执落库后的群聊消息 id（截断时据此定位全文，缺陷 3）。 */
    messageId?: string | null;
  }): Promise<void> {
    const teamId = input.teamId;
    const existing = this.drainTimers.get(teamId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.generation += 1;
      const gen = existing.generation;
      existing.timer = setTimeout(() => {
        void this.executeDrainWake(
          teamId,
          input.mainMemberId,
          input.text,
          gen,
          input.messageId,
        );
      }, this.DRAIN_DEBOUNCE_MS);
    } else {
      const gen = 1;
      const timer = setTimeout(() => {
        void this.executeDrainWake(
          teamId,
          input.mainMemberId,
          input.text,
          gen,
          input.messageId,
        );
      }, this.DRAIN_DEBOUNCE_MS);
      this.drainTimers.set(teamId, { timer, generation: gen });
    }
  }

  private async executeDrainWake(
    teamId: string,
    mainMemberId: string,
    text: string,
    generation: number,
    messageId?: string | null,
  ): Promise<void> {
    // 清理 timer 记录（无论成功与否，防止内存泄漏）
    const entry = this.drainTimers.get(teamId);
    if (entry && entry.generation === generation) {
      this.drainTimers.delete(teamId);
    } else if (entry) {
      // 已被更新的 timer 覆盖，本次是过期 timer → 退出
      return;
    }
    // atomic claim：确保并发 timer 只有一个执行唤醒
    if (this.drainClaims.has(teamId)) {
      return;
    }
    this.drainClaims.add(teamId);
    try {
      // 重新计数（ack 后最新状态）——按 MAIN 派发的所有待回执计数
      if (!this.receipts) {
        return;
      }
      const pending = await this.receipts.countPendingFor({
        fromInstanceId: mainMemberId,
        teamId,
      });
      if (pending > 0) {
        // 未收敛 → 停止任何挂起的 busy-veto 重查（后续 ack / settledHook 会排新 drain）
        this.cancelDrainRecheck(teamId);
        return;
      }
      // busy-veto：主会话 pending / running / executing → 排一次性重查后跳过
      //（v1.0.3 D3：veto 原为裸 return，唤醒信号在主会话忙窗口内蒸发，收敛需再等
      // 一次无关被 ack/过期才有机会补救。重查 120s 进程内定时；pending>0 即停，
      // 连续 veto 超上限放弃——到期扫描与后续 ack 仍是持久化兜底环。）
      const mainSession = await this.prisma.session.findFirst({
        where: { teamMemberId: mainMemberId },
        select: { id: true, status: true, workerId: true },
        orderBy: { updatedAt: 'desc' },
      });
      if (mainSession) {
        if (mainSession.status === 'running') {
          this.armDrainRecheck(teamId, mainMemberId, text, messageId);
          return;
        }
        if (this.workerDispatcher.isSessionPending(mainSession.id)) {
          this.armDrainRecheck(teamId, mainMemberId, text, messageId);
          return;
        }
        if (
          mainSession.workerId &&
          this.workerDispatcher
            .isAgentExecuting(mainSession.workerId, `team:${teamId}`)
            ?.has(mainMemberId)
        ) {
          this.armDrainRecheck(teamId, mainMemberId, text, messageId);
          return;
        }
      }
      // 成员侧 busy-veto（fb_0000000002）：主会话 veto 只看主 Agent 自己；回执超时
      // 过期≠成员干完——成员会话仍 running 时收敛会误导主 Agent 汇总不存在的产出。
      // 与主会话 veto 同构排重查；僵尸成员由 stale-session-converger 状态翻转兜底解除。
      const targetMembers = await this.prisma.messageReceipt.findMany({
        where: {
          fromInstanceId: mainMemberId,
          teamId,
          status: { not: 'pending' },
        },
        distinct: ['toInstanceId'],
        select: { toInstanceId: true },
      });
      if (targetMembers.length > 0) {
        const runningMembers = await this.prisma.session.findMany({
          where: {
            teamMemberId: { in: targetMembers.map((t) => t.toInstanceId) },
            status: 'running',
          },
          select: { id: true },
        });
        if (runningMembers.length > 0) {
          this.armDrainRecheck(teamId, mainMemberId, text, messageId);
          return;
        }
      }
      // 文案区分确认/超时（fb_0000000002 方案 A）：近 24h 终态分布里有过期行 ⇒
      // 明示「超时未确认」而非笼统「已结清」，主 Agent 汇总前先核实相关成员状态。
      const wakeText = await this.buildDrainWakeText(
        teamId,
        mainMemberId,
        text,
      );
      await this.wakeMainAgent({
        isTeam: true,
        taskId: null,
        teamId,
        callerInstanceId: mainMemberId,
        reason: 'drain',
        text: wakeText,
        messageId,
      });
      // 成功唤醒 → 撤销该团队挂起的重查（防重查与后续 ack 重复触发）
      this.cancelDrainRecheck(teamId);
    } catch (err) {
      this.logger.warn(
        `[mcp] drain wake 失败 team=${teamId}（不阻断）：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.drainClaims.delete(teamId);
    }
  }

  /** busy-veto 一次性重查句柄（per-team，进程内）：定时 + 连续 veto 计数 + drain 轴上下文。 */
  private readonly drainRecheckTimers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      vetoes: number;
      mainMemberId: string;
      text: string;
    }
  >();
  /** busy-veto 重查间隔 ms（120s）：主会话忙窗口内收敛信号不再蒸发（v1 单副本，多副本由到期扫描兜底）。 */
  private readonly DRAIN_RECHECK_MS = 120_000;
  /** 连续 busy-veto 重查上限：超限即告警放弃本轮（防死循环计时；后续 ack/到期仍是兜底环）。 */
  private readonly DRAIN_RECHECK_MAX_VETOES = 10;

  /**
   * busy-veto → 排一次性重查（D3）：120s 后重跑 drain 检查（经既有 debounce
   * 全链，若主会话届时仍忙，在 executeDrainWake 内续排下一轮）。同团队重复
   * veto 复用同一条定时器并累加 veto 计数；连续 veto 超上限 → 告警并放弃。
   */
  private armDrainRecheck(
    teamId: string,
    mainMemberId: string,
    text: string,
    messageId?: string | null,
  ): void {
    const existing = this.drainRecheckTimers.get(teamId);
    const vetoes = (existing?.vetoes ?? 0) + 1;
    if (vetoes > this.DRAIN_RECHECK_MAX_VETOES) {
      this.logger.warn(
        `[mcp] drain busy-veto 连续 ${this.DRAIN_RECHECK_MAX_VETOES} 次未消散，放弃本轮重查 team=${teamId}（降级唤醒见下）`,
      );
      if (existing) {
        clearTimeout(existing.timer);
        this.drainRecheckTimers.delete(teamId);
      }
      // fb_0000000002：放弃时不能静默——成员侧 veto 加入后，若回执已全部结清而
      // 成员仍 running，后续既无 ack 也无到期事件再触发 drain，主 Agent 会被永久
      // 搁置。降级为一次性「可能仍在运行」唤醒，由主 Agent 自行判断是否等待。
      void (async () => {
        try {
          const wakeText = await this.buildDrainWakeText(
            teamId,
            mainMemberId,
            text,
            true,
          );
          await this.wakeMainAgent({
            isTeam: true,
            taskId: null,
            teamId,
            callerInstanceId: mainMemberId,
            reason: 'drain',
            text: wakeText,
            messageId,
          });
        } catch (err) {
          this.logger.warn(
            `[mcp] drain give-up 降级唤醒失败（不阻断）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
      return;
    }
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      // 只重跑既有 drain 全链（debounce 200ms）；结果三分支（pending>0 取消 / 再 veto
      // 续排并在 armDrainRecheck 内累加计数 / 唤醒取消）全部在 executeDrainWake 内收敛，
      // 此处不清 entry——veto 计数须跨轮存活才能命中超限放弃。
      void this.checkAndDrainFanOut({
        teamId,
        mainMemberId,
        text,
        messageId,
      });
    }, this.DRAIN_RECHECK_MS);
    this.drainRecheckTimers.set(teamId, { timer, vetoes, mainMemberId, text });
  }

  /** 撤销该团队的挂起重查（成功唤醒 / 未收敛时调用，防与新 drain 计时双触发）。 */
  private cancelDrainRecheck(teamId: string): void {
    const existing = this.drainRecheckTimers.get(teamId);
    if (existing) {
      clearTimeout(existing.timer);
      this.drainRecheckTimers.delete(teamId);
    }
  }

  /**
   * 收敛唤醒文案统计窗口：本轮回执从派发到结账最长约 90min（30min 过期 + 催办链
   * 30min + 扫描宽限），6h 覆盖单轮并留余量；再长会混入往期轮次，故不取更大值。
   */
  private readonly DRAIN_WAKE_TEXT_WINDOW_MS = 6 * 3600_000;

  /**
   * 收敛唤醒文案（fb_0000000002 方案 A）：默认文案笼统说「已结清（已确认或已超时）」，
   * 主 Agent 无法分辨哪些是真正完工确认。本方法按本轮轴（fromInstanceId+teamId）
   * 统计近窗终态回执分布：存在 expired 行 ⇒ 追加「超时未确认，成员可能仍在工作，
   * 汇总前先核实」提示；`gaveUp`（busy-veto 重查超限放弃）⇒ 追加「成员/主会话可能
   * 仍在运行」提示。统计失败不阻断唤醒，降级回原文案。
   */
  private async buildDrainWakeText(
    teamId: string,
    mainMemberId: string,
    fallbackText: string,
    gaveUp = false,
  ): Promise<string> {
    const notes: string[] = [];
    try {
      const since = new Date(Date.now() - this.DRAIN_WAKE_TEXT_WINDOW_MS);
      const grouped = await this.prisma.messageReceipt.groupBy({
        by: ['status'],
        where: {
          fromInstanceId: mainMemberId,
          teamId,
          status: { in: ['acked', 'expired'] },
          createdAt: { gte: since },
        },
        _count: { _all: true },
      });
      const acked = grouped.find((g) => g.status === 'acked')?._count._all ?? 0;
      const expired =
        grouped.find((g) => g.status === 'expired')?._count._all ?? 0;
      if (expired > 0) {
        notes.push(
          `注意：近 6h 本轮终态回执 ${acked + expired} 条中 ${expired} 条为超时未确认` +
            `（成员可能在回执过期时仍在工作）、${acked} 条已确认；汇总产出前请先核实` +
            `超时回执对应成员的实际状态，勿把超时当作完工。`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `[mcp] buildDrainWakeText 统计失败（降级回原文案）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (gaveUp) {
      notes.push(
        '警告：busy 重查连续超限已放弃等待，成员/主会话可能仍在运行；建议先核实实际状态再汇总。',
      );
    }
    if (notes.length === 0) {
      return fallbackText;
    }
    return `${fallbackText} ${notes.join(' ')}`;
  }

  /**
   * 唤醒主 Agent（interrupt 语义）：dispatchAgentMention kind:'wake'。
   * 走 private 频道（按成员）优先，回退群聊。
   * 复用 dispatchToMainAgent 同定位逻辑（但独立方法，避免巡检/ harvest 耦合）。
   *
   * 正文截断（缺陷 3）：唤醒正文预算 200 字符（只发增量，回执原文留群聊），
   * 但截断后必须**附原始 messageId + 详见群聊**——否则接收方无从定位全文。
   */
  private async wakeMainAgent(input: {
    isTeam: boolean;
    taskId: string | null;
    teamId: string | null;
    callerInstanceId: string;
    reason: string;
    text: string;
    /** 回执在群聊里的原始消息 id（截断后据此定位全文）。 */
    messageId?: string | null;
  }): Promise<void> {
    if (!input.teamId) {
      return;
    }
    const mainMemberId = await this.mainMemberOfTeam(input.teamId);
    if (!mainMemberId) {
      return;
    }
    /**
     * 唤醒投递频道：**按 reason 分流**（2026-11-11 用户反馈修正）。
     *
     * 原实现一律「主 Agent 私聊频道优先，找不到才回退群聊」。后果：成员完工回执
     * （fan-out 完成）投递到私聊 ⇒ 主 Agent 在**私聊上下文**被唤醒，按
     * 「私聊默认不公开，需公开结论时调 vteam_group_post」的规则只做私聊回复，
     * **不会在群里汇总**（用户实测：「项目经理收到成员完成消息后，不在群里总结，
     * 而是私聊回复」）。
     *
     * 分流策略：
     * - 完工汇总（非 question/help）→ **群聊优先**：主 Agent 直接在群聊上下文被触发，
     *   天然把汇总发到群里（这正是它该做的事：验收/收尾对全员可见）。
     * - 提问 / 求助 → 私聊优先（立即介入、可能涉及具体上下文细节），回退群聊。
     */
    const isBlocking = input.reason === 'question' || input.reason === 'help';
    let channel: { id: string } | null = null;
    if (!isBlocking) {
      channel = await this.prisma.chatChannel.findFirst({
        where: {
          teamId: input.teamId,
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
        select: { id: true },
      });
    }
    if (!channel) {
      channel = await this.prisma.chatChannel.findFirst({
        where: {
          teamId: input.teamId,
          teamMemberId: mainMemberId,
          deletedAt: null,
        },
        select: { id: true },
      });
    }
    if (!channel && isBlocking) {
      channel = await this.prisma.chatChannel.findFirst({
        where: {
          teamId: input.teamId,
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
        select: { id: true },
      });
    }
    if (!channel) {
      return;
    }
    const wakeText =
      `【子 Agent ${input.reason === 'question' ? '提问' : input.reason === 'help' ? '求助' : 'fan-out 完成'}】` +
      `来自 ${input.callerInstanceId}：${formatWakeBody(input.text, input.messageId)}`;
    if (input.isTeam) {
      await this.workerDispatcher.dispatchAgentMention({
        teamId: input.teamId,
        channelId: channel.id,
        text: wakeText,
        targetInstanceId: mainMemberId,
        kind: 'wake',
      });
    } else if (input.taskId) {
      await this.workerDispatcher.dispatchAgentMention({
        taskId: input.taskId,
        channelId: channel.id,
        text: wakeText,
        targetInstanceId: mainMemberId,
        kind: 'wake',
      });
    }
  }

  /** 团队主成员 id（team.mainAgentMemberId；无归属/未设置 → null）。 */
  /**
   * 团队 fan-out 开门判定：当前任务为进行中 → true；无当前任务/其它状态 → false。
   * 排队中任务不算开门（串行不被打破）。DB 异常直接上抛，调用方 catch 后 fail-open。
   */
  private async isTeamFanOutOpen(teamId: string): Promise<boolean> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { currentTaskId: true },
    });
    const currentTaskId =
      (team as { currentTaskId?: string | null } | null)?.currentTaskId ?? null;
    if (!currentTaskId) return false;
    const taskRow = await this.prisma.task.findUnique({
      where: { id: currentTaskId },
      select: { status: true },
    });
    return (taskRow as { status?: string } | null)?.status === 'in_progress';
  }

  private async mainMemberOfTeam(teamId: string): Promise<string | null> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { mainAgentMemberId: true },
    });
    return (
      (team as { mainAgentMemberId?: string | null } | null)
        ?.mainAgentMemberId ?? null
    );
  }

  /**
   * 团队当前任务 id（team.currentTaskId；无 → null）。
   * 与 isTeamFanOutOpen 同源字段，但独立成方法：改道只需要「有没有可用的当前任务」，
   * 不需要它此刻是否 in_progress（那正是把团队维度关掉的原因）。
   */
  private async currentTaskIdOfTeam(teamId: string): Promise<string | null> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { currentTaskId: true },
    });
    return (
      (team as { currentTaskId?: string | null } | null)?.currentTaskId ?? null
    );
  }

  /**
   * A3：任务维度改道的前置校验——任务必须确实属于该团队。
   * 归属串了会把派发落到别的团队频道（目标成员校验用的是团队成员表，跨团队即错人）。
   */
  private async canSwitchToTaskDimension(
    teamId: string,
    taskId: string,
  ): Promise<boolean> {
    try {
      const taskTeamId = await this.teamIdOfTask(taskId);
      return taskTeamId === teamId;
    } catch (err) {
      this.logger.warn(
        `[mcp] notify_agent 改道校验读任务失败 task=${taskId}（不换道）：${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * A1：目标成员的团队会话状态（团队会话行 = (teamId, teamMemberId) 的 task_id 为空行）。
   *
   * 口径与平台其余部分一致：`SessionLifecycleService.ensureTeamSession` 与
   * `worker-dispatcher` 的 dispatchForTeamTarget 都按 uk_sessions_team_member
   * （= teamId|teamMemberId）解析这一行，故此处直接按该唯一键查。
   *
   * 读错 fail-open 回 null（= 无会话可作证，不阻断派发）。
   */
  private async resolveTargetSessionStatus(
    teamId: string | null,
    teamMemberId: string,
  ): Promise<string | null> {
    if (!teamId) return null;
    try {
      const row = await this.prisma.session.findUnique({
        where: { teamMemberKey: `${teamId}|${teamMemberId}` },
        select: { status: true },
      });
      return (row as { status?: string | null } | null)?.status ?? null;
    } catch (err) {
      this.logger.warn(
        `[mcp] notify_agent 目标会话状态探针读错 team=${teamId} member=${teamMemberId}（fail-open 回 null）：${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * A2：找出「同一发送者 → 同一目标」当前**在途**的派发消息 id（supersede 专用）。
   *
   * 在途口径优先取回执账本：pending 回执 = 目标还没回执 = 派发仍在途，精确且无窗口
   * 依赖（这是「同一对」的语义，不是「最近一条」的语义）。账本无 pending 行时
   * （kind≠execution / 回执已结）回退到消息表粗筛：窗口内由该发送者发给该目标的
   * 最近一条派发（mentions 命中目标实例）。
   *
   * 读错一律 fail-open 回 null（= 没有可替换的在途派发，supersede 退化为普通派发）。
   */
  private async findInFlightDispatchTo(
    channelId: string,
    fromInstanceId: string,
    toInstanceId: string,
  ): Promise<string | null> {
    try {
      const pending = await this.prisma.messageReceipt.findFirst({
        where: {
          fromInstanceId,
          toInstanceId,
          status: MESSAGE_RECEIPT_STATUSES.pending,
        },
        orderBy: { createdAt: 'desc' },
        select: { messageId: true },
      });
      const pendingMessageId =
        (pending as { messageId?: string | null } | null)?.messageId ?? null;
      if (pendingMessageId) return pendingMessageId;
    } catch (err) {
      this.logger.warn(
        `[mcp] notify_agent 在途派发探针（回执账本）读错 from=${fromInstanceId} to=${toInstanceId}（回退消息表粗筛）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      const since = new Date(Date.now() - NOTIFY_SUPERSEDE_WINDOW_MS);
      const rows = await this.prisma.message.findMany({
        where: {
          channelId,
          senderInstanceId: fromInstanceId,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        take: NOTIFY_DEDUP_SCAN_LIMIT,
        select: { id: true, mentions: true },
      });
      if (!Array.isArray(rows)) return null;
      for (const row of rows as Array<{ id: string; mentions: unknown }>) {
        if (mentionsTargetInstance(row?.mentions, toInstanceId)) {
          return row.id;
        }
      }
      return null;
    } catch (err) {
      this.logger.warn(
        `[mcp] notify_agent 在途派发探针（消息表）读错 from=${fromInstanceId} to=${toInstanceId}（fail-open 回 null）：${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * 内容幂等探针（notify-dedup A2）：窗口内同频道同发送者已有归一化正文
   * 相同的行 → 返回其 id（调用方复用，不新建行）；无命中回 null。
   * 比对在 JS 侧逐行归一化后精确相等（窗口内行数极少，DB 只做
   * channel/sender/时间粗筛，避免 JSON path 方言）。读错 fail-open 回
   * null + warn（永不因探针失败阻断正常派发）。
   */
  private async findRecentIdenticalNotify(
    channelId: string,
    senderInstanceId: string,
    text: string,
  ): Promise<string | null> {
    try {
      const since = new Date(Date.now() - NOTIFY_DEDUP_WINDOW_MS);
      const rows = await this.prisma.message.findMany({
        where: {
          channelId,
          senderInstanceId,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        take: NOTIFY_DEDUP_SCAN_LIMIT,
        select: { id: true, content: true },
      });
      if (!Array.isArray(rows)) return null;
      const want = normalizeNotifyText(text);
      for (const row of rows as Array<{ id: string; content: unknown }>) {
        const got = extractNotifyText(row?.content);
        if (got !== null && normalizeNotifyText(got) === want) {
          return row.id;
        }
      }
      return null;
    } catch (err) {
      this.logger.warn(
        `[mcp] notify_agent 幂等探针读错，fail-open 继续派发：${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private async findRecentIdenticalGroupPost(
    channelId: string,
    senderInstanceId: string,
    content: string,
  ): Promise<string | null> {
    try {
      const since = new Date(Date.now() - GROUP_POST_DEDUP_WINDOW_MS);
      const rows = await this.prisma.message.findMany({
        where: {
          channelId,
          senderInstanceId,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        take: GROUP_POST_DEDUP_SCAN_LIMIT,
        select: { id: true, content: true },
      });
      if (!Array.isArray(rows)) return null;
      const wantHash = sha1OfNormalizedText(content ?? '');
      for (const row of rows as Array<{ id: string; content: unknown }>) {
        const got = extractNotifyText(row?.content);
        if (got !== null && sha1OfNormalizedText(got) === wantHash) {
          return row.id;
        }
      }
      return null;
    } catch {
      this.logger.warn(
        `[mcp] group_post 幂等探针读错，fail-open 继续落库 channel=${channelId}`,
      );
      return null;
    }
  }

  /**
   * issue 状态锁（todo4 精确语义，对照 issues.constants 五态机）：
   * open 可派；在途同人（in_progress + 同 assigneeInstanceId）拦并回显原派发消息；
   * 换人放行；终态（resolved/closed/rejected）视为新一轮放行。
   * 读错/未知 issue → fail-open 放行 + warn。
   */
  /**
   * issue 状态锁：仅在「issue 正被该 target 在做 **且 该 issue→target 的回执仍在途**」时拦。
   *
   * 为什么必须看回执在途（死锁修复）：原先只要 `in_progress + 同 assignee` 就拦，但派发是
   * **在写回执之前**被拦的——于是「派发从未送达 → 无回执 → 目标永远不开工 → issue 永远
   * in_progress → 锁永远不开」形成循环死锁（实测：主 Agent 连续 duplicate、无人干预不会自愈）。
   * 改为「无在途回执（或回执已 acked/expired）即放行」后：已 acked 的再派会被内容 dedup 拦，
   * 从未记上账的则获得一次重派机会——保住防重发语义的同时断掉死循环。
   */
  private async checkIssueDispatchAllowed(
    issueId: string,
    targetInstanceId: string,
  ): Promise<{ allowed: boolean; origMessageId?: string }> {
    try {
      const issue = await this.prisma.issue.findUnique({
        where: { id: issueId },
        select: { status: true, assigneeInstanceId: true },
      });
      if (
        !issue ||
        issue.status !== 'in_progress' ||
        !issue.assigneeInstanceId ||
        issue.assigneeInstanceId !== targetInstanceId
      ) {
        return { allowed: true };
      }
      const prior = await this.prisma.messageReceipt.findFirst({
        where: { issueId, toInstanceId: targetInstanceId },
        orderBy: { createdAt: 'desc' },
        select: { messageId: true, status: true },
      });
      // 无回执 / 回执非 pending → 目标侧没有在途派发，放行（断死循环的关键）
      if (!prior || prior.status !== 'pending') {
        return { allowed: true };
      }
      return {
        allowed: false,
        ...(prior.messageId ? { origMessageId: prior.messageId } : {}),
      };
    } catch (err) {
      this.logger.warn(
        `[mcp] issue 锁读取失败 issue=${issueId}，fail-open 放行：${err instanceof Error ? err.message : String(err)}`,
      );
      return { allowed: true };
    }
  }

  /**
   * issue 门拦截的留痕与升级（best-effort：任一步失败只 warn，绝不影响拦截语义与派发返回）。
   *
   * 为什么必须留痕：原先被拦只有一条 logger.warn，平台侧无任何可查痕迹 → 页面/看板不知道
   * 「谁被拦、拦了多久」，也没有人会去解锁 → 死锁无人发现（与 ② 的循环死锁互为因果）。
   *
   * 升级规则（每 30 分钟窗口至多一次，防刷屏）：窗口内已有 ≥1 条 dispatch_blocked 时（即
   * 这是窗口内第 2 次被拦）向该频道发一条 system 提示；第 3 次起计数 ≥2 不再触发。
   */
  private async recordIssueGateBlock(
    issueId: string,
    targetInstanceId: string,
    callerInstanceId: string,
    channelId: string,
  ): Promise<void> {
    const since = new Date(Date.now() - 30 * 60_000);
    let blockedInWindow = 0;
    try {
      blockedInWindow = await this.prisma.issueActivity.count({
        where: {
          issueId,
          action: 'dispatch_blocked',
          createdAt: { gte: since },
        },
      });
      await this.prisma.issueActivity.create({
        data: {
          id: await this.idGen.nextId('ia'),
          issueId,
          action: 'dispatch_blocked',
          actorType: 'agent',
          actorId: null,
          instanceId: callerInstanceId,
          metadata: {
            reason: 'issue_gate',
            targetInstanceId,
            attemptedAt: new Date().toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      this.logger.warn(
        `[mcp] issue 锁留痕失败 issue=${issueId}：${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (blockedInWindow >= 1) {
      try {
        const text =
          `⚠️ 派发被工单门禁连续拦截（issue ${issueId} → ${targetInstanceId}，` +
          `${blockedInWindow + 1} 次/30 分钟窗口）：工单处于「进行中」但该目标没有在途回执。` +
          `请人工处理：① 用 force + forceReason 重派；② 或把 issue 打回 open 再派；` +
          `③ 或在【计划 Tab】人工推进。`;
        const message = await this.prisma.message.create({
          data: {
            id: await this.idGen.nextId('m'),
            channelId,
            senderType: SENDER_TYPE.system,
            senderId: null,
            content: { text, parts: [] } as Prisma.InputJsonValue,
            mentions: null,
            status: MESSAGE_STATUS.sent,
          },
        });
        await this.realtime.broadcast(
          EVENT_TYPES.CHAT_MESSAGE_NEW,
          { message: this.toMessageDto(message) },
          { type: 'channel', id: channelId },
        );
      } catch (err) {
        this.logger.warn(
          `[mcp] issue 锁升级提示发送失败 issue=${issueId}：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * join 报告行审计记账（v1.0.3 D4/D5）：sub→main 的 answer 报告不立 pending 债，
   * 落库即 acked（纯审计行）——不排自动催办 timer、不入 fan-out pending 计数、
   * 不参与到期扫描；消灭回执错误轴向（from=sub）触发的幽灵 drain 与 join 行
   * nudge 引信（D5）。写失败仅告警，绝不阻断已落库的 join 报告。
   * dedup_key 永久唯一（与常规派发行同族组键）：同内容重复报告撞 P2002 →
   * 审计行已存在，跳过即可（行本身已无 pending 语义）。
   */
  private async writeJoinAuditReceipt(input: {
    messageId: string;
    taskId: string | null;
    teamId: string | null;
    fromInstanceId: string;
    toInstanceId: string;
    content: string;
    issueId: string | null;
  }): Promise<void> {
    try {
      if (!input.teamId) {
        this.logger.warn(
          `[mcp] join 审计行缺团队归属 message=${input.messageId}，跳过记账`,
        );
        return;
      }
      await this.prisma.messageReceipt.create({
        data: {
          id: await this.idGen.nextId('mr'),
          messageId: input.messageId,
          fromInstanceId: input.fromInstanceId,
          toInstanceId: input.toInstanceId,
          taskId: input.taskId,
          teamId: input.teamId,
          summary: input.content.slice(0, 100),
          status: MESSAGE_RECEIPT_STATUSES.acked,
          ackedAt: new Date(),
          dedupKey: buildMessageReceiptDedupKey({
            fromInstanceId: input.fromInstanceId,
            toInstanceId: input.toInstanceId,
            content: input.content,
          }),
          issueId: input.issueId,
          // audit-only 行无到期语义；expiresAt 非空列，按缺省 30min 形式化填值
          expiresAt: new Date(
            Date.now() + RECEIPT_TIMEOUT_DEFAULT_MIN * 60_000,
          ),
          kind: MESSAGE_RECEIPT_KINDS.dispatch,
        },
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'P2002') {
        this.logger.warn(
          `[mcp] join 审计行落库失败 message=${input.messageId}（不阻断报告）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // P2002（含主键冲突极端形态）→ 同内容报告重复，审计行已存在，静默跳过
    }
  }

  private async scheduleReceiptNudge(input: {
    messageId: string;
    channelId: string;
    taskId: string | null;
    teamId: string | null;
    fromInstanceId: string;
    toInstanceId: string;
    assigneeName: string;
    fromName?: string | null;
    content: string;
    /**
     * 回执去重键的正文来源（缺省 = content）。批次 A2 的更正派发按**实际派发的
     * 正文**组键：同正文重发会撞上原派发的去重键（唯一约束），更正这条消息就
     * 拿不到自己的回执行——账本记的还是那条已被替换的旧派发。
     */
    dedupContent?: string;
    issueId: string | null;
    receiptTimeoutMin?: number;
  }): Promise<void> {
    try {
      if (!input.teamId) {
        this.logger.warn(
          `[mcp] receipt-nudge 缺团队归属 message=${input.messageId}，跳过记账`,
        );
        return;
      }
      const timeoutMin = normalizeReceiptTimeoutMin(input.receiptTimeoutMin);
      const dedupKey = buildMessageReceiptDedupKey({
        fromInstanceId: input.fromInstanceId,
        toInstanceId: input.toInstanceId,
        content: input.dedupContent ?? input.content,
      });
      let receiptId: string;
      let dueAt: Date;
      try {
        const created = (await this.prisma.messageReceipt.create({
          data: {
            id: await this.idGen.nextId('mr'),
            messageId: input.messageId,
            fromInstanceId: input.fromInstanceId,
            toInstanceId: input.toInstanceId,
            taskId: input.taskId,
            teamId: input.teamId,
            summary: input.content.slice(0, 100),
            status: MESSAGE_RECEIPT_STATUSES.pending,
            dedupKey,
            issueId: input.issueId,
            expiresAt: new Date(Date.now() + timeoutMin * 60 * 1000),
            kind: MESSAGE_RECEIPT_KINDS.dispatch,
          },
        })) as unknown as { id: string; expiresAt: Date };
        receiptId = created.id;
        dueAt = new Date(created.expiresAt);
      } catch (err) {
        if ((err as { code?: string })?.code !== 'P2002') {
          throw err;
        }
        // 仅 dedupKey 唯一冲突是「同内容重派」的预期幂等路径；
        // 主键（PRIMARY）冲突是 id 生成器失配的信号，必须上抛而非静默吞掉，
        // 否则催办会无声消失（见 2026-09-16 mr_ 前缀缺 resync 事故）。
        // MySQL 下 Prisma 的 meta.target 为字符串（约束名），PG 为数组——两者兼容。
        const target = (err as { meta?: { target?: unknown } }).meta?.target;
        const targetList = Array.isArray(target) ? target : [target];
        const isDedupConflict = targetList.some(
          (t) => typeof t === 'string' && t.includes('dedup_key'),
        );
        if (!isDedupConflict) {
          throw err;
        }
        const existing = (await this.prisma.messageReceipt.findFirst({
          where: { dedupKey },
        })) as unknown as {
          id: string;
          status?: string;
          expiresAt: Date;
        } | null;
        if (!existing || existing.status !== MESSAGE_RECEIPT_STATUSES.pending) {
          this.logger.warn(
            `[mcp] receipt-nudge 记账去重命中非 pending 行 message=${input.messageId}，跳过排期`,
          );
          return;
        }
        receiptId = existing.id;
        dueAt = new Date(existing.expiresAt);
      }
      if (!this.timers) {
        this.logger.warn(
          `[mcp] receipt-nudge TriggerService 未装配 receipt=${receiptId}（记账已落库，自动催办缺席）`,
        );
        return;
      }
      const payload: ReceiptNudgePayload = {
        receiptId,
        teamId: input.teamId,
        taskId: input.taskId,
        channelId: input.channelId,
        messageId: input.messageId,
        fromInstanceId: input.fromInstanceId,
        toInstanceId: input.toInstanceId,
        assigneeName: input.assigneeName,
        fromName: input.fromName ?? null,
      };
      await this.timers.schedule(
        RECEIPT_NUDGE_KIND,
        dueAt,
        payload,
        buildTriggerDedupKey(
          TRIGGER_KIND.RECEIPT_NUDGE,
          input.teamId,
          receiptId,
        ),
      );
    } catch (err) {
      this.logger.warn(
        `[mcp] receipt-nudge 排期失败 message=${input.messageId}（不阻断派发）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 批次 A4 结算钩子（消息/产出物落库之后调用）。
   *
   * 两条销账路径，都**只减不增**（me_0000000030：绝不能靠再发一次派发来"清"账——
   * 每加一行账都在放大误报催办）：
   *   ① 引用即销账：正文**精确**引用了派发 messageId ⇒ 该派发的 pending 回执行结账
   *      （me_0000000237；治 me_0000000016 / me_0000000115 / me_0000000169
   *      「群聊答复不算回执」造成的误报催办）；
   *   ② 主 Agent 应答：发言者是团队主 Agent ⇒ 它收到的 question/help 回执行结账
   *      （me_0000000061：主 Agent 明明答了，账本却一直 pending ⇒ 平台反过去催它）。
   *
   * 失败一律只 warn：销账是**补偿性**动作，绝不能因为它把正常投递搞挂。
   */
  private async settleReceiptsAfterDelivery(input: {
    teamId: string | null;
    /** 消息所在频道；产出物没有频道 ⇒ 空串（跳过路径②）。 */
    channelId: string;
    actorInstanceId: string;
    content: string;
    postedAt?: Date | null;
  }): Promise<void> {
    if (!this.receipts) {
      return;
    }
    try {
      await this.receipts.settleByReference({
        teamId: input.teamId,
        actorInstanceId: input.actorInstanceId,
        content: input.content,
      });
    } catch (err) {
      this.logger.warn(
        `[mcp] 引用销账失败（不阻断投递）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!input.channelId || !input.teamId) {
      return;
    }
    try {
      await this.receipts.settleQuestionReceiptsAfterMainPost({
        teamId: input.teamId,
        channelId: input.channelId,
        actorInstanceId: input.actorInstanceId,
        postedAt: input.postedAt ?? undefined,
      });
    } catch (err) {
      this.logger.warn(
        `[mcp] 主 Agent 应答结账失败（不阻断投递）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 批次 A4：被 supersede 替换掉的旧派发销账。
   *
   * 批次 A 的 supersede 让新派发**替换**旧派发（旧消息正文带「该条作废」标记），
   * 但旧派发的回执行一直 pending——那条派发已作废，**永远不会有人回** ⇒ 必然被催办、
   * 必然升级 ⇒ 必须销账（reason=superseded）。
   *
   * 只减不增：结的是**既有行**，不新建回执行（me_0000000030）。
   */
  private async settleSupersededReceipt(input: {
    messageId: string;
    teamId: string | null;
  }): Promise<void> {
    if (!this.receipts) {
      return;
    }
    try {
      const settled = await this.receipts.settleSupersededDispatch({
        messageId: input.messageId,
        teamId: input.teamId,
      });
      if (settled > 0) {
        this.logger.log(
          `[mcp] supersede：旧派发 ${input.messageId} 的 ${settled} 条回执行已销账（该派发已作废，不会有人回）`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `[mcp] supersede 旧派发销账失败（不阻断派发）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * read_file：读取任务产出物文件内容（agent B 读 agent A 传递的文件，可跨 worker）。
   * 1. **归档优先**：查该 taskId 已归档产出物（artifactVersion.filePath 非空），filePath
   *    归一化与 fileRef 归一化相等即命中（filePath 保存 agent 经 group_post 直发时的
   *    原始 fileRef）→ 用 contentRef 从 uploads 目录读内容（无跨 worker 网络开销）。
   * 2. **server 上传目录直读**（is_0000000018）：fileRef 为 `/uploads/*` 控制面落盘文件
   *    但未在任务归档命中（如任务 backgroundDocs 经 POST /uploads 上传、未归档为产出物）——
   *    直接从 server uploads 目录读取。修复「任务级背景文档 read_file 404」：此前落入
   *    worker 拉取兜底，worker 文件系统不存在 server 侧 /uploads 路径 → 404。
   * 3. **worker 拉取兜底**：非 /uploads 引用 → 从调用方 worker（ctx.workerId）工作区拉取
   *    （跨 worker 场景由归档层覆盖——agent B 读的是 agent A 已归档的文件）。
   * maxBytes 截断（默认 256KB，zod 已限 1MB 上限）；utf8 解码失败（二进制）→ base64 前缀。
   */
  async readFile(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      fileRef: string;
      maxBytes?: number;
      selfInstanceId?: string;
    },
  ): Promise<ReadFileResult> {
    args.selfInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    const maxBytes = this.normalizeMaxBytes(args.maxBytes);
    if (args.fileRef.startsWith('art_')) {
      const artifactId = args.fileRef.split('@')[0].split('/')[0].split('?')[0];
      const direct = await this.prisma.artifactVersion.findFirst({
        where: { artifactId, artifact: { taskId: args.taskId } },
        orderBy: { version: 'desc' },
        select: { contentRef: true },
      });
      if (direct)
        return this.readFromArchive(direct.contentRef, args.fileRef, maxBytes);
      const art = await this.prisma.artifact.findUnique({
        where: { id: artifactId },
        select: { taskId: true },
      });
      if (art?.taskId === args.taskId) {
        const v2 = await this.prisma.artifactVersion.findFirst({
          where: { artifactId },
          orderBy: { version: 'desc' },
          select: { contentRef: true },
        });
        if (v2)
          return this.readFromArchive(v2.contentRef, args.fileRef, maxBytes);
      }
    }
    const target = FileStorageService.normalizeFileRef(args.fileRef);
    const versions = await this.prisma.artifactVersion.findMany({
      where: { artifact: { taskId: args.taskId }, filePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { contentRef: true, filePath: true },
    });
    const hit = versions.find(
      (v) =>
        v.filePath !== null &&
        FileStorageService.normalizeFileRef(v.filePath) === target,
    );
    if (hit) {
      return this.readFromArchive(hit.contentRef, args.fileRef, maxBytes);
    }
    // is_0000000018：调用方显式传 `/uploads/*` 控制面落盘文件（如任务 backgroundDocs，
    // 经 POST /uploads 上传、未归档为产出物）→ server 上传目录直读，不再落入 worker
    // 拉取（worker 文件系统无 server 侧 /uploads 路径 → 404）。仅对**原始 fileRef** 为
    // /uploads 前缀生效；worker 原始路径（/tmp/opencode/*）归一化后虽也是 /uploads/*，
    // 但文件在 worker 工作区，仍走 worker 拉取兜底。
    if (args.fileRef.startsWith('/uploads/')) {
      return this.readFromArchive(target, args.fileRef, maxBytes);
    }
    return this.fetchFromWorker(ctx, args.taskId, args.fileRef, maxBytes);
  }

  /**
   * submit_artifact：agent 直接提交产出物（替代 <artifact> 标签声明）。
   * - selfInstanceId：工具必填调用方实例 id，assertWorkerTask 校验为活跃执行实例
   *   （防跨实例伪造产出物归属）。
   * - text：直接调 ArtifactsService.append 落库（幂等去重/版本 append/验收锁定语义复用）。
   * - doc/file：复用 FR-41 拉取归档——从调用方 worker（ctx.workerId）工作区拉取文件 →
   *   落盘 uploads → archiveFetchedFile 归档（type=file、filePath=fileRef 原文、
   *   contentRef=落盘 URL、title 取工具入参）。拉取失败（worker 不存在 404 /
   *   fetchFile 非 2xx 的 WorkerUnavailableException 503）原样上抛——read_file 语义，
   *   提交失败必须让调用方（模型）知道。
   * - **作者归属**：三类产出物一律记录提交者对应的模板 Agent id
   *   （`artifact_versions.author_agent_id`），解析路径 = 调用方实例 id →
   *   team_members 行 → agent_id；解析不到 ⇒ NULL（不抛错）。
   *   该列是协调度指标「PM 产出物数」唯一的归岗依据，缺失即假阴性。
   * 参数校验失败（text 缺 content / doc/file 缺 fileRef）→ 400 `ARTIFACT_INVALID`。
   */
  async submitArtifact(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      selfInstanceId?: string;
      type: 'text' | 'doc' | 'file';
      title: string;
      content?: string;
      fileRef?: string;
      category?: string;
    },
  ): Promise<{
    artifactId: string;
    version: number;
    status: 'created' | 'appended' | 'duplicate';
  }> {
    const instanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    // 产出物作者（Agent id）：按提交者实例 id 解析（团队成员行 → 模板 Agent）。
    // 解析不到 ⇒ null（不抛错）：缺作者不能把一次正常的提交搞失败。
    const authorAgentId = await this.resolveArtifactAuthorAgentId(instanceId);

    // 岗位级产出物门禁（项目经理不下场）：PM 只允许提交「进度/风险/协调/核验/派发」
    // 类记录（category 缺省或「其他」），需求/设计/实现/用例/测试报告/计划属于各专业
    // 岗位的交付物，PM 提交直接被拒绝——把「不要越界」从提示词变成技术卡点。
    try {
      const seat = await (this.prisma as any).teamMember.findUnique({
        where: { id: instanceId },
        select: { role: { select: { key: true } } },
      });
      if (seat?.role?.key === 'project_manager') {
        const forbidden = [
          '需求',
          '设计',
          '实现',
          '测试用例',
          '测试报告',
          '计划',
        ];
        if (args.category && forbidden.includes(args.category)) {
          throw new BadRequestException({
            code: 'ARTIFACT_ROLE_FORBIDDEN',
            message:
              `项目经理不产出「${args.category}」类交付物：请先 vteam_notify_agent 派发给对应岗位，` +
              '只提交进度/风险/协调/核验类记录（category 用「其他」或省略）。',
          });
        }
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      // 查询失败 fail-open：不因岗位校验查询异常阻断正常提交
    }

    if (
      args.category !== undefined &&
      !(ARTIFACT_CATEGORIES as readonly string[]).includes(args.category)
    ) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
        message:
          'category 须为需求/设计/实现/测试用例/测试报告/运维/计划/其他其一，不传为未分类',
      });
    }

    if (args.type === 'text') {
      if (!args.content) {
        throw new BadRequestException({
          code: PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
          message: 'type=text 时 content 必填',
        });
      }
      const result = await this.artifactsService.append(
        args.taskId,
        {
          taskId: args.taskId,
          type: 'text',
          title: args.title,
          content: args.content,
          ...(args.category !== undefined ? { category: args.category } : {}),
        },
        { authorAgentId },
      );
      // 批次 A4：产出物正文/标题精确引用了派发 messageId ⇒ 该派发回执行结账
      // （引用即销账，me_0000000237；**只减不增**，me_0000000030）。
      await this.settleReceiptsAfterDelivery({
        teamId: await this.teamIdOfTask(args.taskId),
        channelId: '',
        actorInstanceId: args.selfInstanceId,
        content: `${args.title}\n${args.content}`,
      });
      return this.toSubmitResult(result);
    }

    if (!args.fileRef) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
        message: 'type=doc/file 时 fileRef 必填',
      });
    }
    const fileResult = await this.submitFileArtifact(
      ctx,
      args.taskId,
      args.title,
      args.fileRef,
      args.category,
      authorAgentId,
    );
    // 文件型产出物正文在文件里，平台只能看到标题 ⇒ 引用只可能写在标题上。
    await this.settleReceiptsAfterDelivery({
      teamId: await this.teamIdOfTask(args.taskId),
      channelId: '',
      actorInstanceId: args.selfInstanceId,
      content: args.title,
    });
    return fileResult;
  }

  /**
   * issue_create：在任务内创建 issue（创建者=调用方实例，creatorAgentId 落库）。
   * 三参数归属校验（selfInstanceId 必填防冒充）→ IssuesService.createByAgent。
   * assigneeInstanceId：指派到具体任务实例（落库 issue.assigneeInstanceId）。
   */
  async issueCreate(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      selfInstanceId?: string;
      title: string;
      description?: string;
      tags?: string[];
      assigneeInstanceId?: string;
    },
  ) {
    const callerInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    return this.issuesService.createByAgent(callerInstanceId, args.taskId, {
      taskId: args.taskId,
      title: args.title,
      description: args.description,
      tags: args.tags,
      assigneeInstanceId: args.assigneeInstanceId,
    });
  }

  /**
   * issue_list：任务内 issue 列表（status 可选过滤，无分页）。
   * 三参数归属校验 → IssuesService.findAllByAgent（agent 团队校验 + 返回 DTO 数组）。
   */
  async issueList(
    ctx: PlatformMcpContext,
    args: { taskId: string; selfInstanceId?: string; status?: IssueStatus },
  ) {
    const callerInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    return this.issuesService.findAllByAgent(
      callerInstanceId,
      args.taskId,
      args.status,
    );
  }

  /**
   * issue_get：单 issue 详情。
   * 三参数归属校验 → IssuesService.findOneByAgent（issue 归属 taskId 404 + agent 团队校验）。
   */
  async issueGet(
    ctx: PlatformMcpContext,
    args: { taskId: string; selfInstanceId?: string; issueId: string },
  ) {
    const callerInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    return this.issuesService.findOneByAgent(
      callerInstanceId,
      args.taskId,
      args.issueId,
    );
  }

  /** issue_update：部分更新 title/description/tags。三参数归属校验 → IssuesService.updateByAgent。 */
  async issueUpdate(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      selfInstanceId?: string;
      issueId: string;
      title?: string;
      description?: string;
      tags?: string[];
    },
  ) {
    const callerInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    return this.issuesService.updateByAgent(
      callerInstanceId,
      args.taskId,
      args.issueId,
      {
        title: args.title,
        description: args.description,
        tags: args.tags,
      },
    );
  }

  /** issue_transition：状态流转（reject 时 reason 必填，透传服务层校验）。三参数归属校验 → IssuesService.transitionByAgent。 */
  async issueTransition(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      selfInstanceId?: string;
      issueId: string;
      action: IssueTransitionAction;
      reason?: string;
    },
  ) {
    const callerInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    return this.issuesService.transitionByAgent(
      callerInstanceId,
      args.taskId,
      args.issueId,
      args.action,
      args.reason,
    );
  }

  async taskTransition(
    ctx: PlatformMcpContext,
    args: {
      taskId: string;
      selfInstanceId?: string;
      action: TaskTransitionAction;
      reason?: string;
    },
  ) {
    if (args.action === 'accept' || args.action === 'archive') {
      throw new ForbiddenException({
        code: TASK_ERRORS.TASK_AGENT_COMPLETION_FORBIDDEN,
        message:
          '仅人类用户可在管理界面验收完成/归档任务，Agent 不可调用 accept/archive；请向用户报告任务已就绪、等待人工验收，不要重复调用',
      });
    }
    args.selfInstanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    // start 无平台侧计划门：是否先出计划由所绑定 agent 的 prompt 表达；执行确认走
    // opencode question/permission → QuestionModal 由用户明确批准（见 P4）。
    return this.tasksService.transitionByAgent(
      args.taskId,
      args.selfInstanceId,
      args.action,
      args.reason ? { reason: args.reason } : undefined,
    );
  }

  /**
   * question_confirm：托管模式下确认成员请求（权限由调用方 ROLE 的 toolAllows 决定，
   * 复用 task_transition 权限模式）。
   *
   * 双作用域：任务级请求传 taskId（任务维度）；团队级请求（如团队增员确认）传 teamId
   * （团队维度）。归属/防冒充经 resolveExecContext 解析（taskId 优先，无 taskId 时走团队
   * 维度，跨作用域无回退）。`confirmByAgent` 按落库作用域键校验：团队维度请求落库为
   * `team:<teamId>`（`confirmByAgent` 已内建 `team:` 前缀分支），故此处按 `exec.kind`
   * 还原同一作用域键，并以解析出的调用方身份 `exec.callerId` 作为 instanceId。
   */
  async questionConfirm(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      requestId: string;
      kind: 'question' | 'permission';
      answers?: string[][] | null;
      response?: 'once' | 'always' | 'reject';
    },
  ) {
    const exec = await this.resolveExecContext(ctx, args);
    return this.questionsService.confirmByAgent({
      taskId: exec.kind === 'task' ? exec.taskId : `team:${exec.teamId}`,
      instanceId: exec.callerId,
      requestId: args.requestId,
      kind: args.kind,
      answers: args.answers,
      response: args.response,
    });
  }

  /**
   * task_create：团队会话无任务时建任务（team-free-chat todo-4；
   * remove-project-dimension Todo 7 去 pid：团队即归属，无项目防提权门）。
   * 上下文解析：taskId 优先走任务维度；无 taskId 走团队维度（经 resolveExecContext）。
   * 身份门禁（原「是否主 Agent」403）已移除：调用方身份由 resolveExecContext
   * （assertWorkerTask/Team，防冒充/跨任务）先行校验，建任务资格由调用方 ROLE 的
   * toolAllows 授权；任务维度目标团队取 task.teamId，团队维度取 exec.teamId。
   * 主 Agent 身份仅按 team.mainAgentMemberId 判定，不读取任务侧历史主标量。
   * 成功路径经 TasksService.createByAgent（attribution createdBy = 团队用户成员
   * owner 回填；永不直调 create，其按调用方 userId 的团队成员校验会 403 agent）。
   */
  async taskCreate(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      title: string;
      description?: string;
      priority?: string;
      longRunning?: boolean;
    },
  ): Promise<unknown> {
    const exec = await this.resolveExecContext(ctx, args);
    let teamId: string;
    if (exec.kind === 'task') {
      const task = await this.prisma.task.findUnique({
        where: { id: exec.taskId },
        select: { id: true, teamId: true },
      });
      if (!task) {
        throw new NotFoundException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: '任务不存在',
        });
      }
      // task_create 不再做「是否主 Agent」的身份门禁：调用方身份由
      // resolveExecContext（assertWorkerTask，防冒充/跨任务）先行校验，团队成员资格
      // 由调用方 ROLE 的 toolAllows 授权，建任务目标团队只依据 task.teamId。
      // 任务上下文只用于取得 teamId；主 Agent 身份仍由 team.mainAgentMemberId 判定。
      if (!task.teamId) {
        throw new BadRequestException(
          '当前任务未绑定团队，无法解析建任务目标团队',
        );
      }
      teamId = task.teamId;
    } else {
      const team = await this.prisma.team.findUnique({
        where: { id: exec.teamId },
        select: { id: true },
      });
      if (!team) {
        throw new NotFoundException('团队不存在');
      }
      teamId = team.id;
    }
    // 用 `=== true` 而非直接透传：MCP 入参无 class-validator 兜底（swagger-mcp 走 asDto
    // 无校验转换），照 memory_save 的 autoInject 先例把真值字符串（"yes"/1）收敛为 false。
    return this.tasksService.createByAgent(exec.callerId, {
      title: args.title,
      description: args.description,
      priority: args.priority,
      teamId,
      longRunning: args.longRunning === true,
    });
  }

  /**
   * skill_create：沉淀新 SKILL.md（learning-mode P2）。
   * 身份门禁（原「仅主 Agent」双上下文 403）已移除：调用权限由调用方 ROLE 的
   * toolAllows 决定；归属冒充（selfInstanceId 非会话成员）由 resolveExecContext
   * 经 assertWorkerTask/Team 先行 403。落库不依赖 teamId（任务维度仅做任务存在性
   * 校验后继续；团队维度仅做团队存在性校验）。
   * 内容门：全文超 100KB → 400；parseSkillMarkdown 先行（frontmatter
   * 非法 → 400 SKILL_FRONTMATTER_INVALID）；file 适配由 MCP 输入合成
   * （originalname `<name>.md` + utf8 byte length + text/markdown）。
   * 落库复用 SkillsService.create（事务 + v1 历史，enabled 固定 false
   * 默认停用，name 重复 409 由其抛出）。
   */
  async skillCreate(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      name: string;
      description?: string;
      content: string;
    },
  ): Promise<unknown> {
    const exec = await this.resolveExecContext(ctx, args);
    if (exec.kind === 'task') {
      const task = await this.prisma.task.findUnique({
        where: { id: exec.taskId },
        select: { id: true, teamId: true },
      });
      if (!task) {
        throw new NotFoundException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: '任务不存在',
        });
      }
      // skill_create 不做「是否主 Agent」的身份门禁，也不因任务无团队而拒绝：
      // resolveExecContext（assertWorkerTask）已校验调用方归属；落库不依赖 teamId。
    } else {
      const team = await this.prisma.team.findUnique({
        where: { id: exec.teamId },
        select: { id: true },
      });
      if (!team) {
        throw new NotFoundException('团队不存在');
      }
    }
    const skills = this.skillsService;
    if (!skills) {
      throw new ServiceUnavailableException('技能服务未就绪，无法沉淀技能');
    }
    const byteLen = Buffer.byteLength(args.content, 'utf8');
    if (byteLen > SKILL_CREATE_MAX_BYTES) {
      throw new BadRequestException(
        `SKILL.md 全文超过 100KB 上限（实际 ${byteLen} 字节），请精简后重试`,
      );
    }
    const { frontmatter, content } = parseSkillMarkdown(args.content);
    return skills.create({
      frontmatter,
      content,
      file: {
        originalname: `${args.name}.md`,
        size: byteLen,
        mimetype: 'text/markdown',
        buffer: Buffer.from(args.content, 'utf8'),
      },
    });
  }

  /** 技能管理统一取 SkillsService（未装配 → 503，与 skillCreate 同口径）。 */
  private requireSkillsService() {
    if (!this.skillsService) {
      throw new ServiceUnavailableException('技能服务未就绪，无法管理技能');
    }
    return this.skillsService;
  }

  /** skill_list：列出技能（分页 + 名称模糊），与人工列表共用 SkillsService.findAll。 */
  async skillList(
    _ctx: PlatformMcpContext,
    args: { name?: string; page?: number; pageSize?: number },
  ): Promise<unknown> {
    return this.requireSkillsService().findAll({
      name: args.name,
      page: args.page,
      pageSize: args.pageSize,
    });
  }

  /** skill_get：按 id 读 SKILL.md 全文（与人工查看共用 findContent）。 */
  async skillGet(
    _ctx: PlatformMcpContext,
    args: { id: string },
  ): Promise<unknown> {
    return this.requireSkillsService().findContent(args.id);
  }

  /** skill_update：修改元信息/全文（content 同 skill_create 有 100KB 上限）。 */
  async skillUpdate(
    _ctx: PlatformMcpContext,
    args: {
      id: string;
      name?: string;
      description?: string;
      content?: string;
    },
  ): Promise<unknown> {
    if (args.content !== undefined) {
      const byteLen = Buffer.byteLength(args.content, 'utf8');
      if (byteLen > SKILL_CREATE_MAX_BYTES) {
        throw new BadRequestException(
          `SKILL.md 全文超过 100KB 上限（实际 ${byteLen} 字节），请精简后重试`,
        );
      }
    }
    return this.requireSkillsService().update(args.id, {
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.description !== undefined
        ? { description: args.description }
        : {}),
      ...(args.content !== undefined ? { content: args.content } : {}),
    });
  }

  /** skill_delete：物理删除（与人工 DELETE 端点共用 remove，含绑定清理+广播）。 */
  async skillDelete(
    _ctx: PlatformMcpContext,
    args: { id: string },
  ): Promise<unknown> {
    return this.requireSkillsService().remove(args.id);
  }

  // ------------------------------------------------------------------
  // 通用凭证管理（credential.view / credential.manage）
  // ------------------------------------------------------------------

  /** vteam_credential 统一入口：action=list（元数据/摘要，不含明文）/ get（详情，可按权限 reveal 明文）。 */
  async credential(
    ctx: PlatformMcpContext,
    args:
      | {
          action: 'list';
          taskId?: string;
          teamId?: string;
          selfInstanceId?: string;
          type?: 'mcp' | 'generic';
          query?: string;
          page?: number;
          pageSize?: number;
        }
      | {
          action: 'get';
          taskId?: string;
          teamId?: string;
          selfInstanceId?: string;
          id?: string;
          name?: string;
          scope?: 'personal' | 'workspace' | 'platform';
          reveal?: boolean;
        },
  ): Promise<unknown> {
    const svc = this.requireCredentialsService();
    const { actor, teamId, taskId } = await this.resolveCredentialActor(
      ctx,
      args,
    );
    if (args.action === 'list') {
      return svc.listForAgent(actor, {
        type: args.type,
        query: args.query,
        page: args.page,
        pageSize: args.pageSize,
      });
    }
    const result = await svc.getForAgent(actor, {
      id: args.id,
      name: args.name,
      scope: args.scope,
      reveal: args.reveal === true,
    });
    if (args.reveal === true && result.revealed !== undefined) {
      await this.recordCredentialAudit('credential.value.view', actor, {
        credentialId: result.definition.id,
        credentialName: result.definition.name,
        type: result.definition.type,
        scopes: result.revealed.map((r) => r.scope),
        teamId,
        ...(taskId ? { taskId } : {}),
      });
    }
    return result;
  }

  /** vteam_credential_manage 统一入口：create / update / delete（只管理定义，不写值；delete 走用户确认门）。 */
  async credentialManage(
    ctx: PlatformMcpContext,
    args:
      | {
          action: 'create';
          taskId?: string;
          teamId?: string;
          selfInstanceId?: string;
          type: 'mcp' | 'generic';
          name: string;
          description?: string;
          attributes?: Record<string, unknown>;
          viewPolicy?: 'main_agent' | 'owner' | 'admins' | 'members';
        }
      | {
          action: 'update';
          taskId?: string;
          teamId?: string;
          selfInstanceId?: string;
          id: string;
          name?: string;
          description?: string | null;
          attributes?: Record<string, unknown> | null;
          viewPolicy?: 'main_agent' | 'owner' | 'admins' | 'members';
        }
      | {
          action: 'delete';
          taskId?: string;
          teamId?: string;
          selfInstanceId?: string;
          id: string;
        },
  ): Promise<unknown> {
    const svc = this.requireCredentialsService();
    const { actor, teamId, taskId, agentId } =
      await this.resolveCredentialActor(ctx, args);
    if (args.action === 'create') {
      const created = await svc.createForAgent(actor, {
        name: args.name,
        type: args.type,
        ...(args.description !== undefined
          ? { description: args.description }
          : {}),
        ...(args.attributes !== undefined
          ? { attributes: args.attributes }
          : {}),
        ...(args.viewPolicy !== undefined
          ? { viewPolicy: args.viewPolicy }
          : {}),
      });
      await this.recordCredentialAudit('credential.definition.create', actor, {
        credentialId: created.id,
        credentialName: created.name,
        type: created.type,
        teamId,
        ...(taskId ? { taskId } : {}),
      });
      return { created: true, credential: created };
    }
    if (args.action === 'update') {
      const updated = await svc.updateForAgent(actor, args.id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.description !== undefined
          ? { description: args.description }
          : {}),
        ...(args.attributes !== undefined
          ? { attributes: args.attributes }
          : {}),
        ...(args.viewPolicy !== undefined
          ? { viewPolicy: args.viewPolicy }
          : {}),
      });
      await this.recordCredentialAudit('credential.definition.update', actor, {
        credentialId: updated.id,
        credentialName: updated.name,
        changedFields: [
          ...(args.name !== undefined ? ['name'] : []),
          ...(args.description !== undefined ? ['description'] : []),
          ...(args.attributes !== undefined ? ['attributes'] : []),
          ...(args.viewPolicy !== undefined ? ['viewPolicy'] : []),
        ],
        teamId,
        ...(taskId ? { taskId } : {}),
      });
      return { updated: true, credential: updated };
    }
    // delete：先校验权限/引用，再发起用户确认门（question_confirm），确认后由 onResolved 执行。
    const preview = await svc.assertDefinitionManageableByAgent(actor, args.id);
    const question = `确定要删除凭证「${preview.name}」吗？删除后其定义及全部主体值将一并删除，且无法恢复。`;
    const createdQuestion = await this.questionsService.createForPlatform(
      '',
      {
        question,
        header: '删除凭证确认',
        options: ['确认', '取消'],
      },
      {
        ...(agentId ? { agentId } : {}),
        teamId,
        requesterInstanceId: actor.memberId,
        onResolved: async (resolved) => {
          try {
            if (resolved.answers?.[0]?.[0] !== '确认') {
              this.logger.log(`[credential] 删除凭证被用户取消：${preview.id}`);
              return;
            }
            await svc.deleteForAgent(actor, preview.id);
            await this.recordCredentialAudit(
              'credential.definition.delete',
              actor,
              {
                credentialId: preview.id,
                credentialName: preview.name,
                type: preview.type,
                teamId,
                ...(taskId ? { taskId } : {}),
              },
            );
            this.logger.log(
              `[credential] 删除凭证已确认执行：${preview.id}（actorType=${resolved.actor.type}）`,
            );
          } catch (err) {
            this.logger.warn(
              `[credential] 删除凭证确认执行失败：${preview.id} ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        },
      },
    );
    this.logger.log(
      `[credential] 发起删除凭证确认：${preview.id} requestId=${createdQuestion.requestId}`,
    );
    return {
      status: 'pending_confirmation',
      requestId: createdQuestion.requestId,
      credential: preview,
      message:
        '删除凭证需用户确认，已发起确认请求；用户确认后执行删除，取消则保持不动',
    };
  }

  /** 凭证服务统一取用（未装配 → 503）。 */
  private requireCredentialsService(): McpCredentialsService {
    if (!this.credentials) {
      throw new ServiceUnavailableException('凭证服务未就绪，无法管理凭证');
    }
    return this.credentials;
  }

  /**
   * 解析凭证工具的调用者身份：
   * - 归属/防冒充复用 resolveExecContext（seat 级 tmm_）；
   * - 团队主 Agent 身份 = Team.mainAgentMemberId === 调用者席位；
   * - 映射用户 = 成员创建者（personal 值归属 / 创建者匹配 / 管理员判定用）。
   */
  private async resolveCredentialActor(
    ctx: PlatformMcpContext,
    args: { taskId?: string; teamId?: string; selfInstanceId?: string },
  ): Promise<{
    actor: CredentialAgentActor;
    teamId: string;
    taskId: string | null;
    agentId: string | null;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    const taskId = exec.kind === 'task' ? exec.taskId : null;
    const teamId =
      exec.kind === 'team' ? exec.teamId : await this.teamIdOfTask(exec.taskId);
    if (!teamId) {
      throw new BadRequestException('无法解析团队上下文，无法操作凭证');
    }
    const seat = await this.prisma.teamMember.findUnique({
      where: { id: exec.callerId },
      select: {
        id: true,
        teamId: true,
        agentId: true,
        memberId: true,
        member: { select: { createdBy: true } },
      },
    });
    if (!seat) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '调用方席位不存在，无法操作凭证',
      });
    }
    if (seat.teamId !== teamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '调用方席位不属于当前团队，禁止操作凭证',
      });
    }
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: {
        id: true,
        workspaceId: true,
        mainAgentMemberId: true,
        createdBy: true,
      },
    });
    if (!team) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: `团队不存在：${teamId}`,
      });
    }
    // 映射用户只取席位绑定成员的创建者（fail-closed：解析不到则不暴露任何 personal 值，
    // 不回落任务/团队创建者，避免把管理员个人凭证误当调用者本人）。
    const userId = seat.member?.createdBy ?? null;
    return {
      actor: {
        workspaceId: team.workspaceId,
        userId,
        memberId: seat.id,
        isMainAgent: team.mainAgentMemberId === seat.id,
      },
      teamId,
      taskId,
      agentId: seat.agentId ?? null,
    };
  }

  /** 凭证审计（不记录明文；写入失败仅告警不阻断主链路）。 */
  private async recordCredentialAudit(
    action: string,
    actor: CredentialAgentActor,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (!this.auditLogs) return;
      await this.auditLogs.record({
        workspaceId: actor.workspaceId,
        actorType: 'agent',
        actorId: actor.memberId,
        action,
        category: 'security',
        target: `credential:${String(metadata.credentialId ?? '')}`,
        summary: `Agent 凭证操作：${action}`,
        metadata,
      });
    } catch (err) {
      this.logger.warn(
        `[credential] 审计写入失败（不阻断主链路）：${action} ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 精确去重探针（T4 记忆演进，mirror submit_artifact duplicate 语义）。
   * 同 level + 同归属（team 级按 teamId，global 级 teamId=null）+ 同 contentHash
   * 的未删除行即命中 → 调用方直接返 duplicate，不新增行。check-then-insert
   * 竞态接受（不建唯一键）；相似文本合并只做 prompt 提示，不阻塞。
   */
  private async findDuplicateMemory(
    level: MemoryLevel,
    teamId: string | null,
    contentHash: string,
    roleId: string | null = null,
  ): Promise<{ id: string } | null> {
    return this.prisma.memory.findFirst({
      where: {
        deletedAt: null,
        level,
        teamId,
        ...(roleId ? { roleId } : {}),
        contentHash,
      },
      select: { id: true },
    });
  }

  /**
   * role 级记忆的归属岗位解析：**从调用方的 TeamMember.roleId 反查**，不接收入参。
   * 与 team 级「teamId 从 task 行反查」同一防跨归属思路——agent 不能替别的岗位写记忆。
   * 成员行缺失 / 未绑定岗位（roleId=null）→ null，由调用方抛 400。
   */
  private async resolveCallerRoleId(
    teamId: string,
    memberId: string,
  ): Promise<string | null> {
    const member = await this.prisma.teamMember.findFirst({
      where: { id: memberId, teamId },
      select: { roleId: true },
    });
    return member?.roleId ?? null;
  }

  /**
   * memory_save 团队维度：team/role/global（task 级记忆已删除 → 400）。
   * project 级已下线（400 指引改用 team）；team/role 级直接落 teamId（role 级另落
   * roleId=调用方岗位，未绑岗位 → 400）；global 级仅团队主 Agent 可写
   * （成员 === team.mainAgentMemberId，否则 403）。
   * 落库 taskId 置空（团队记忆无任务归属），createdBy = 团队成员 id。
   * autoInject 由 agent 自行决定（缺省 false = 仅 memory_list 按需检索）。
   * T4：先按 contentHash 精确去重（含 roleId 归属），命中即返 {status:'duplicate'} 不落库。
   */
  private async memorySaveForTeam(
    teamId: string,
    memberId: string,
    args: {
      selfInstanceId?: string;
      level: MemoryLevel;
      content: string;
      description?: string;
      tags?: string[];
      autoInject?: boolean;
    },
  ): Promise<{
    memoryId: string;
    level: MemoryLevel;
    status: MemorySaveStatus;
  }> {
    if ((args.level as string) === 'project') {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: 'project 级记忆已下线，请改用 level=team（团队级记忆）',
      });
    }
    if (
      args.level !== MEMORY_LEVELS.team &&
      args.level !== MEMORY_LEVELS.role &&
      args.level !== MEMORY_LEVELS.global
    ) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        message:
          '任务级记忆已删除，请改用 level=team（团队级）/ level=role（角色级）或 level=global（全局记忆）',
      });
    }
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { id: true, name: true, mainAgentMemberId: true },
    });
    if (!team) {
      throw new NotFoundException('团队不存在');
    }
    if (
      args.level === MEMORY_LEVELS.global &&
      team.mainAgentMemberId !== memberId
    ) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '仅主 Agent 可写入全局记忆，禁止普通成员写 global 级',
      });
    }
    // role 级：岗位从调用方成员行反查（不接收 roleId 入参，防替别的岗位写记忆）
    let memoryRoleId: string | null = null;
    if (args.level === MEMORY_LEVELS.role) {
      memoryRoleId = await this.resolveCallerRoleId(teamId, memberId);
      if (!memoryRoleId) {
        throw new BadRequestException({
          code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
          message:
            '你当前未绑定岗位，无法写入 role 级记忆。请改用 level=team（团队级），或让管理员为你的成员行绑定岗位（TeamMember.roleId）',
        });
      }
    }
    const description = (
      args.description?.trim() || args.content.slice(0, 120)
    ).slice(0, 255);
    const contentHash = computeMemoryContentHash(args.content);
    const scopedTeamId = args.level === MEMORY_LEVELS.global ? null : teamId;
    const duplicate = await this.findDuplicateMemory(
      args.level,
      scopedTeamId,
      contentHash,
      memoryRoleId,
    );
    if (duplicate) {
      return { memoryId: duplicate.id, level: args.level, status: 'duplicate' };
    }
    const tm = await this.prisma.teamMember.findFirst({
      where: { id: memberId, teamId },
      select: { agentId: true, alias: true },
    });
    const sess = await this.prisma.session.findFirst({
      where: { teamId, teamMemberId: memberId },
      select: { id: true },
    });
    const channel = await this.findTeamGroupChannel(teamId);
    const memory = await this.prisma.memory.create({
      data: {
        id: await this.idGen.nextId('me'),
        level: args.level,
        taskId: null,
        teamId: scopedTeamId,
        roleId: memoryRoleId,
        autoInject: args.autoInject === true,
        content: args.content,
        contentHash,
        description,
        tags: (args.tags ?? null) as Prisma.InputJsonValue | null,
        createdBy: memberId,
        sourceAgentId: tm?.agentId ?? null,
        sourceInstanceId: memberId,
        sourceType: 'agent',
        sessionId: sess?.id ?? null,
        sessionTitle: team.name ?? tm?.alias ?? null,
        channelId: channel?.id ?? null,
      } as any,
    });
    return { memoryId: memory.id, level: args.level, status: 'created' };
  }

  /**
   * memory_save：写入平台记忆（memory-management Todo 2；团队级见 Todo 5；
   * session-unification Todo 9 起仅 team/global，level=task → 400 MEMORY_LEVEL_INVALID）。
   * - 三参数归属校验（selfInstanceId 必填防冒充，对齐落库类工具 groupPost/submitArtifact）。
   * - 级别校验（Metis M3/M4 + Todo 9）：
   *   - team：teamId 从 task 行反查（**不接收 teamId 入参**，防跨团队写入——
   *     写 team 级 = 写当前任务所属团队的记忆；任务无团队归属 → 400）；
   *   - project：已下线（400 指引改用 team，防绕过 schema 直调 service）；
   *   - global：**仅主 Agent 可写**（任务所属团队 mainAgentMemberId === selfInstanceId，
   *     否则 403 PLATFORM_MCP_FORBIDDEN，防全局污染）。
   * - 落库 memories（me_ 前缀 IdGenerator 生成；createdBy=selfInstanceId 精确归属；
   *   tags 为 Json 列，无标签传 null）。
   * - T4 精确去重：同 level + 同归属 + 同 contentHash（sha256 归一化 content）的
   *   未删除行已存在 → 返回 {memoryId, level, status:'duplicate'}，不新增行
   *   （mirror submit_artifact duplicate 语义；相似文本合并只做 prompt 提示）。
   * 返回 {memoryId, level, status}。
   */
  async memorySave(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      level: MemoryLevel;
      content: string;
      description?: string;
      tags?: string[];
      autoInject?: boolean;
    },
  ): Promise<{
    memoryId: string;
    level: MemoryLevel;
    status: MemorySaveStatus;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    // 身份归一（2026-11-17）：后续按「席位」语义使用 args.selfInstanceId
    // （createdBy / team_main 比对 / 席位查询），用解析结果回写避免 undefined。
    args.selfInstanceId = exec.callerId;
    // 团队维度：task 级记忆必须有任务锚点（干净 400 指引传 taskId）；
    // team/global 级走团队分支（team.mainAgentMemberId 仅约束 global）。
    if (exec.kind === 'team') {
      return this.memorySaveForTeam(exec.teamId, exec.callerId, args);
    }
    // project 级已下线（zod schema 已拒绝，此处防绕过 schema 直调 service）。
    if ((args.level as string) === 'project') {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: 'project 级记忆已下线，请改用 level=team（团队级记忆）',
      });
    }
    const taskId = exec.taskId;

    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }

    // 级别校验（显式分支 + 兜底 400，纵深防御）：2026-09-30 起 team/role/global 三级，
    // level=task → 400 MEMORY_LEVEL_INVALID；
    // team 级从 task 反查 teamId（不接收入参，防跨团队写入）；role 级另从调用方成员行
    // 反查 roleId（同样不接收入参，防替别的岗位写记忆）；global 级仅主 Agent 可写（防全局污染，Metis M3）。
    // 非法 level 不再落入 global 分支（zod schema 已保证合法，此处防绕过 schema 直调 service）。
    const memoryTaskId: string | null = null;
    let memoryTeamId: string | null = null;
    let memoryRoleId: string | null = null;
    if (
      args.level === MEMORY_LEVELS.team ||
      args.level === MEMORY_LEVELS.role
    ) {
      memoryTeamId = (task as { teamId?: string | null }).teamId ?? null;
      if (!memoryTeamId) {
        throw new BadRequestException(
          `${args.level} 级记忆需要团队上下文（当前任务无团队归属）`,
        );
      }
      if (args.level === MEMORY_LEVELS.role) {
        memoryRoleId = await this.resolveCallerRoleId(
          memoryTeamId,
          args.selfInstanceId,
        );
        if (!memoryRoleId) {
          throw new BadRequestException({
            code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
            message:
              '你当前未绑定岗位，无法写入 role 级记忆。请改用 level=team（团队级），或让管理员为你的成员行绑定岗位（TeamMember.roleId）',
          });
        }
      }
    } else if (args.level === MEMORY_LEVELS.global) {
      const globalTeamId = (task as { teamId?: string | null }).teamId ?? null;
      const globalTeam = globalTeamId
        ? await this.prisma.team.findUnique({
            where: { id: globalTeamId },
            select: { mainAgentMemberId: true },
          })
        : null;
      const globalMainId =
        (globalTeam as { mainAgentMemberId?: string | null } | null)
          ?.mainAgentMemberId ?? null;
      if (!globalMainId || globalMainId !== args.selfInstanceId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: '仅主 Agent 可写入全局记忆，禁止普通成员写 global 级',
        });
      }
    } else {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        message:
          '任务级记忆已删除，请改用 level=team（团队级）/ level=role（角色级）或 level=global（全局记忆）',
      });
    }

    const description = (
      args.description?.trim() || args.content.slice(0, 120)
    ).slice(0, 255);
    const contentHash = computeMemoryContentHash(args.content);
    const duplicate = await this.findDuplicateMemory(
      args.level,
      memoryTeamId,
      contentHash,
      memoryRoleId,
    );
    if (duplicate) {
      return { memoryId: duplicate.id, level: args.level, status: 'duplicate' };
    }
    let sourceAgentId: string | null = null;
    let sessionId: string | null = null;
    let sessionTitle: string | null = null;
    let channelId: string | null = null;
    try {
      const member = await this.prisma.teamMember.findUnique({
        where: { id: args.selfInstanceId },
        select: { agentId: true, alias: true, teamId: true },
      });
      if (member) sourceAgentId = member.agentId;
      const sess = await this.prisma.session.findFirst({
        where: { teamMemberId: args.selfInstanceId },
        select: { id: true },
      });
      if (sess) sessionId = sess.id;
      const taskRow = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { title: true },
      });
      if (taskRow) sessionTitle = taskRow.title;
      const memberTeamId =
        (member as { teamId?: string | null } | null)?.teamId ?? null;
      const ch = memberTeamId
        ? await this.prisma.chatChannel.findFirst({
            where: {
              teamId: memberTeamId,
              type: CHANNEL_TYPE.team_group,
              deletedAt: null,
            },
            select: { id: true },
          })
        : null;
      if (ch) channelId = ch.id;
      if (!sessionTitle && member?.alias) sessionTitle = member.alias;
    } catch {}
    const memory = await this.prisma.memory.create({
      data: {
        id: await this.idGen.nextId('me'),
        level: args.level,
        taskId: memoryTaskId,
        teamId: memoryTeamId,
        roleId: memoryRoleId,
        autoInject: args.autoInject === true,
        content: args.content,
        contentHash,
        description,
        tags: (args.tags ?? null) as Prisma.InputJsonValue | null,
        createdBy: args.selfInstanceId,
        sourceAgentId,
        sourceInstanceId: args.selfInstanceId,
        sourceType: 'agent',
        sessionId,
        sessionTitle,
        channelId,
      } as any,
    });
    return { memoryId: memory.id, level: args.level, status: 'created' };
  }

  /**
   * memory_update：按 id 更新平台记忆（T4 记忆演进，content/description/tags 部分更新；
   * 2026-10-14 起支持 scope（level）变更：team/role/global 之间迁移，见下方 scope 段）。
   * 1. 双上下文归属校验（resolveExecContext：worker 会话 + selfInstanceId 防冒充，
   *    复用 assertWorkerTask/Team）。
   * 2. 先读行：不存在/已软删 → 404 MEMORY_NOT_FOUND。
   * 3. 团队所有权：team 级行要求行 teamId === 执行团队（task 维度取任务所属团队），
   *    否则 403；global 级行仅执行团队主 Agent 可改（mirror save 的主门），否则 403；
   *    存量 task 级行要求同任务，否则 403。
   * 4. scope 变更（args.level 与 row.level 不同时）：目标范围解析（global → teamId/roleId
   *    置空；team → teamId=执行团队；role → teamId=执行团队 + 已存在的 AgentRole 行），
   *    目标范围鉴权（任一端是 global → 主 Agent，否则要求行归属执行团队），
   *    目标范围内同 contentHash 活跃行 → 409 MEMORY_DUPLICATE。
   * 5. 全空 → 400；content 传空字串/空白 → 400（防空内容覆盖有效记忆）；
   *    content 更新同步重算 contentHash。
   * 返回 {memoryId, level, status:'updated'}。
   */
  async memoryUpdate(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      memoryId: string;
      content?: string;
      description?: string;
      tags?: string[];
      autoInject?: boolean;
      level?: MemoryLevel;
      roleId?: string;
    },
  ): Promise<{
    memoryId: string;
    level: string;
    status: MemoryUpdateStatus;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    const row = await this.prisma.memory.findUnique({
      where: { id: args.memoryId },
    });
    if (!row || row.deletedAt) {
      throw new NotFoundException({
        code: MEMORY_ERRORS.MEMORY_NOT_FOUND,
        message: '记忆条目不存在',
      });
    }
    let execTeamId: string | null = null;
    if (exec.kind === 'team') {
      execTeamId = exec.teamId;
    } else {
      const task = await this.prisma.task.findUnique({
        where: { id: exec.taskId },
        select: { teamId: true },
      });
      if (!task) {
        throw new NotFoundException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: '任务不存在',
        });
      }
      execTeamId = task.teamId ?? null;
    }
    if (row.level === MEMORY_LEVELS.team || row.level === MEMORY_LEVELS.role) {
      if (!execTeamId || row.teamId !== execTeamId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: '仅归属团队可更新该记忆，禁止跨团队更新',
        });
      }
      // role 级：团队内任意成员可改（与 team 级同级，不按岗位隔离——记忆归属团队，
      // 岗位只是受众维度；越权写 role 级才需要在 save 侧按调用方岗位反查）。
    } else if (row.level === MEMORY_LEVELS.global) {
      const mainTeam = execTeamId
        ? await this.prisma.team.findUnique({
            where: { id: execTeamId },
            select: { mainAgentMemberId: true },
          })
        : null;
      if (!mainTeam || mainTeam.mainAgentMemberId !== exec.callerId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: '仅主 Agent 可更新全局记忆，禁止普通成员改 global 级',
        });
      }
    } else if (exec.kind !== 'task' || row.taskId !== exec.taskId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '仅归属任务可更新该记忆，禁止跨任务更新',
      });
    }

    // scope（level）变更：目标范围解析 → 目标范围鉴权 → 目标范围内同内容撞车 409。
    // level 与当前一致（或不传）时不走此路径，退化为常规字段更新。
    let targetLevel: string | null = null;
    let targetTeamId: string | null = null;
    let targetRoleId: string | null = null;
    if (args.level !== undefined && args.level !== row.level) {
      if (args.level === MEMORY_LEVELS.global) {
        targetLevel = MEMORY_LEVELS.global;
        targetTeamId = null;
        targetRoleId = null;
      } else if (args.level === MEMORY_LEVELS.team) {
        if (!execTeamId) {
          throw new BadRequestException({
            code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
            message: '当前执行上下文无团队归属，无法将记忆改为 team 级',
          });
        }
        targetLevel = MEMORY_LEVELS.team;
        targetTeamId = execTeamId;
        targetRoleId = null;
      } else if (args.level === MEMORY_LEVELS.role) {
        if (!execTeamId) {
          throw new BadRequestException({
            code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
            message: '当前执行上下文无团队归属，无法将记忆改为 role 级',
          });
        }
        if (!args.roleId) {
          throw new BadRequestException({
            code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
            message: 'level=role 必须提供 roleId（目标岗位 id，ar_ 前缀）',
          });
        }
        const role = await this.prisma.agentRole.findUnique({
          where: { id: args.roleId },
          select: { id: true },
        });
        if (!role) {
          throw new BadRequestException({
            code: PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
            message: '目标岗位不存在（roleId 无效），请确认岗位 id 后重试',
          });
        }
        targetLevel = MEMORY_LEVELS.role;
        targetTeamId = execTeamId;
        targetRoleId = args.roleId;
      }

      // 鉴权：「来源或目标」任一端是 global → 必须为执行团队主 Agent（与本方法既有
      // global 门、memorySave 的 global 门同口径）；否则（team↔role）要求行归属执行团队。
      if (
        row.level === MEMORY_LEVELS.global ||
        targetLevel === MEMORY_LEVELS.global
      ) {
        const mainTeam = execTeamId
          ? await this.prisma.team.findUnique({
              where: { id: execTeamId },
              select: { mainAgentMemberId: true },
            })
          : null;
        if (!mainTeam || mainTeam.mainAgentMemberId !== exec.callerId) {
          throw new ForbiddenException({
            code: PLATFORM_MCP_ERRORS.FORBIDDEN,
            message: '仅主 Agent 可变更记忆可见范围（涉及 global 级）',
          });
        }
      } else if (!execTeamId || row.teamId !== execTeamId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: '仅归属团队可变更记忆可见范围，禁止跨团队',
        });
      }

      // 去重：content 未更新时沿用原去重键；目标范围内（非本行、未软删、同 level +
      // 同归属）已有同 hash 活跃行 → 409 MEMORY_DUPLICATE。
      const newHash =
        args.content !== undefined
          ? computeMemoryContentHash(args.content)
          : row.contentHash;
      if (newHash) {
        const duplicate = await this.prisma.memory.findFirst({
          where: {
            id: { not: row.id },
            deletedAt: null,
            level: targetLevel,
            teamId: targetTeamId,
            roleId: targetRoleId,
            contentHash: newHash,
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new ConflictException({
            code: MEMORY_ERRORS.MEMORY_DUPLICATE,
            message: '目标范围内已存在同内容记忆',
          });
        }
      }
    }

    if (
      args.content === undefined &&
      args.description === undefined &&
      args.tags === undefined &&
      args.autoInject === undefined &&
      args.level === undefined
    ) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: '至少提供 content/description/tags/autoInject/level 之一',
      });
    }
    if (args.content !== undefined && args.content.trim().length === 0) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: 'content 不得为空（空白字符视为未提供有效内容）',
      });
    }
    const data: Prisma.MemoryUpdateInput = {};
    if (args.content !== undefined) {
      data.content = args.content;
      data.contentHash = computeMemoryContentHash(args.content);
    }
    if (args.description !== undefined) {
      data.description = (
        args.description.trim() || (args.content ?? row.content).slice(0, 120)
      ).slice(0, 255);
    }
    if (args.tags !== undefined) {
      data.tags = args.tags as Prisma.InputJsonValue;
    }
    if (args.autoInject !== undefined) {
      data.autoInject = args.autoInject;
    }
    if (targetLevel !== null) {
      data.level = targetLevel;
      data.teamId = targetTeamId;
      data.roleId = targetRoleId;
    }
    const updated = await this.prisma.memory.update({
      where: { id: row.id },
      data,
    });
    return { memoryId: updated.id, level: updated.level, status: 'updated' };
  }

  /**
   * memory_list：平台记忆的元信息索引与按需检索（双模一体，替代自动注入；只读，无 selfInstanceId）。
   *
   * **双模判定**——传任一过滤参数即检索模式，一个都不传即列出模式：
   * - 检索模式（`query` 非空 / `level` / `tags` 非空 / `sourceInstanceId` /
   *   `sourceAgentId` / `sessionId` 任一存在）：既有行为原样保留——where 内叠加
   *   token/source 过滤、`sortMemoriesByImportance` 重要度排序、limit 截断
   *   （缺省 20，1~50）、对**实际返回**的 id fire-and-forget 计 `refCount+1`，
   *   返回含 `content` 的完整条目。
   * - 列出模式（无任何过滤参数）：复用**同一份可见范围计算**（team+本人岗位 role+global），
   *   `findMany({deletedAt:null, OR: whereOr})` 后仅做重要度排序（不截断），
   *   返回**元信息**（id/level/description/tags/refCount/lastUsedAt/createdAt/
   *   autoInject/mergedIntoId/teamId/roleId）——**不含 content、不计 refCount**
   *   （首屏列表不该把引用计数刷成虚高，正文按需用 query 再拉）。
   *
   * 其余约束（归属校验、project 级已下线 400、level=task 400、任务不存在 404、
   * 无可见范围返回 []）两模式共用，保持不变。
   */
  async memoryList(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      query?: string;
      level?: MemoryLevel;
      tags?: string[];
      sourceInstanceId?: string;
      sourceAgentId?: string;
      sessionId?: string;
      limit?: number;
    },
  ): Promise<Array<MemorySearchItem | MemoryListItem>> {
    const exec = await this.resolveExecContext(ctx, args);

    // project 级已下线（zod schema 已拒绝，此处防绕过 schema 直调 service）。
    if ((args.level as string) === 'project') {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: 'project 级记忆已下线，请改用 level=team（团队级记忆）',
      });
    }

    // session-unification Todo 9：任务级记忆已删除，level=task 一律 400
    // MEMORY_LEVEL_INVALID（双上下文，任务查找之前拦截）。
    if ((args.level as string) === 'task') {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        message:
          '任务级记忆已删除，请改用 level=team（团队级记忆）或 level=global（全局记忆）',
      });
    }

    // 可见范围：所属团队的 team 级（task 无团队归属则不匹配）+ global 级 +
    // **调用方自己岗位的 role 级**（roleId 从调用方成员行反查，不接收入参——否则可搜
    // 别的岗位记忆）；level 入参收窄到单级。
    const whereOr: Prisma.MemoryWhereInput[] = [];
    const wantLevel = (lv: MemoryLevel) =>
      args.level === undefined || args.level === lv;
    if (exec.kind === 'team') {
      if (wantLevel(MEMORY_LEVELS.team)) {
        whereOr.push({ level: MEMORY_LEVELS.team, teamId: exec.teamId });
      }
      if (wantLevel(MEMORY_LEVELS.role)) {
        const roleId = await this.resolveCallerRoleId(
          exec.teamId,
          exec.callerId,
        );
        // 未绑岗位 → 该分支不产出条件（而非 push 空 roleId 匹配全团队 role 记忆）
        if (roleId) {
          whereOr.push({
            level: MEMORY_LEVELS.role,
            teamId: exec.teamId,
            roleId,
          });
        }
      }
      if (wantLevel(MEMORY_LEVELS.global)) {
        whereOr.push({ level: MEMORY_LEVELS.global });
      }
    } else {
      const task = await this.prisma.task.findUnique({
        where: { id: exec.taskId },
        select: { teamId: true },
      });
      if (!task) {
        throw new NotFoundException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: '任务不存在',
        });
      }
      const taskTeamId = (task as { teamId?: string | null }).teamId ?? null;
      if (taskTeamId && wantLevel(MEMORY_LEVELS.team)) {
        whereOr.push({
          level: MEMORY_LEVELS.team,
          teamId: taskTeamId,
        });
      }
      if (taskTeamId && wantLevel(MEMORY_LEVELS.role)) {
        const roleId = await this.resolveCallerRoleId(
          taskTeamId,
          exec.callerId,
        );
        if (roleId) {
          whereOr.push({
            level: MEMORY_LEVELS.role,
            teamId: taskTeamId,
            roleId,
          });
        }
      }
      if (wantLevel(MEMORY_LEVELS.global)) {
        whereOr.push({ level: MEMORY_LEVELS.global });
      }
    }
    if (whereOr.length === 0) {
      // 如 level=team 但任务无团队归属 → 无可见范围，返回空
      return [];
    }

    // 双模判定：任一过滤参数（query/level/tags/source*）→ 检索模式（含 content、重要度
    // 排序、命中计 refCount，保持既有行为不变）；一个都没传 → 列出模式（只要元信息，
    // 不截断、不计数）。
    const hasFilter =
      (args.query !== undefined && args.query.trim().length > 0) ||
      args.level !== undefined ||
      (args.tags !== undefined && args.tags.length > 0) ||
      Boolean(args.sourceInstanceId) ||
      Boolean(args.sourceAgentId) ||
      Boolean(args.sessionId);

    if (!hasFilter) {
      const rows = await this.prisma.memory.findMany({
        where: { deletedAt: null, OR: whereOr },
        orderBy: { createdAt: 'desc' },
      });
      // 与检索模式同一把重要度尺子排序，但不做 limit 截断（列出全部可见）
      // 且不计 refCount（首屏列表不该把「翻了一遍」刷成被引用）。
      return sortMemoriesByImportance(rows).map((row) => ({
        id: row.id,
        level: row.level,
        description: row.description ?? null,
        tags: row.tags,
        refCount: row.refCount,
        lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        autoInject: row.autoInject,
        mergedIntoId: row.mergedIntoId ?? null,
        teamId: row.teamId ?? null,
        roleId: row.roleId ?? null,
      }));
    }

    const tokens = args.query
      ? args.query.trim().split(/\s+/).filter(Boolean)
      : [];
    const tokenFilters: Prisma.MemoryWhereInput[] = tokens.map((t) => ({
      OR: [{ content: { contains: t } }, { description: { contains: t } }],
    }));
    const sourceFilters: Prisma.MemoryWhereInput[] = [];
    if (args.sourceInstanceId)
      sourceFilters.push({ sourceInstanceId: args.sourceInstanceId });
    if (args.sourceAgentId)
      sourceFilters.push({ sourceAgentId: args.sourceAgentId });
    if (args.sessionId) sourceFilters.push({ sessionId: args.sessionId });
    const andBlocks: Prisma.MemoryWhereInput[] = [
      { OR: whereOr },
      ...tokenFilters,
      ...sourceFilters,
    ];
    const where: Prisma.MemoryWhereInput =
      tokenFilters.length > 0 || sourceFilters.length > 0
        ? { deletedAt: null, AND: andBlocks }
        : { deletedAt: null, OR: whereOr };
    const rows = await this.prisma.memory.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });

    const limit = this.normalizeMemoryLimit(args.limit);
    const ranked = sortMemoriesByImportance(
      this.filterMemoryByTags(rows, args.tags),
    ).slice(0, limit);

    // 命中计数：只计 agent 真正看到的这 limit 条（tags 淘汰行/截断行非命中，
    // 计入会刷虚高 refCount）；fire-and-forget——失败仅告警，否则一次 DB 抖动
    // 就让 agent 拿不到记忆，比计数丢失严重得多。
    const hitIds = ranked.map((row) => row.id);
    if (hitIds.length > 0) {
      void this.prisma.memory
        .updateMany({
          where: { id: { in: hitIds } },
          data: { refCount: { increment: 1 }, lastUsedAt: new Date() },
        })
        .catch((err: unknown) => {
          this.logger.warn(
            `memory_list 引用计数失败（不影响返回） ids=${hitIds.length}：${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    return ranked.map((row) => ({
      id: row.id,
      level: row.level,
      content: row.content,
      description: row.description ?? null,
      tags: row.tags,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      sourceAgentId: row.sourceAgentId ?? null,
      sourceInstanceId: row.sourceInstanceId ?? null,
      sourceType: row.sourceType ?? null,
      sessionId: row.sessionId ?? null,
      sessionTitle: row.sessionTitle ?? null,
      channelId: row.channelId ?? null,
    }));
  }

  /**
   * memory_archive：归档团队级记忆（memory-enhancement Todo 8a，记忆整理 P3 入口）。
   * 归属：resolveExecContext（selfInstanceId 防冒充，与 memorySave/memoryUpdate 同源）。
   * scope：**仅 team 级且归属调用方团队**（决策⑤：global / role 行 → 403，不给 Agent
   * 跨归属/跨级别的整理入口）；已软删行 → 404（重复归档不可恢复为「再归档一次」）。
   * 写入：走 memories/memory-state.ts 的共享软删出口（与 REST DELETE /memories/:id
   * 同一语义）——**不硬删**，purge/restore 不暴露给 Agent。
   */
  async memoryArchive(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      memoryId: string;
    },
  ): Promise<{
    memoryId: string;
    level: string;
    status: MemoryArchiveStatus;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    const row = await this.findMemoryRowOrThrow(args.memoryId);
    assertTeamScopedMemoryRow(row, await this.resolveExecTeamId(exec));
    await archiveMemoryRow(this.prisma, row.id);
    return { memoryId: row.id, level: row.level, status: 'archived' };
  }

  /**
   * memory_merge：语义重复记忆合并（Todo 8a）。先 vteam_memory(action:"list") 核对内容，
   * 由 Agent 判断哪条留作 target，服务端只守不变量：
   * 1. 两行定位（任一不存在/已软删 → 404；source 已归档再合并即命中此路径）；
   * 2. 同 id → 400（自合并无意义，且会让 refCount 翻倍）；
   * 3. scope：两行都必须是本团队 team 级（同 memoryArchive 决策⑤）；
   * 4. **单事务 + 条件 claim**：先以 `deletedAt: null` 为条件把 source 归档
   *    （mergedIntoId + deletedAt），count=0 说明已被归档/他人认领 → 整体回滚；
   *    再在同一事务内读 source.refCount 并 `target.refCount +=` 该值。
   *    计数转移与归档必须同生共死，否则出现
   *    「引用计数丢在已归档行上、target 重要性被低估」的半合并态。
   * 入参不含 refCount / mergedIntoId / deletedAt（对 Agent 只读）。
   */
  async memoryMerge(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      sourceId: string;
      targetId: string;
    },
  ): Promise<{ merged: true; targetId: string; transferredRef: number }> {
    const exec = await this.resolveExecContext(ctx, args);
    if (args.sourceId === args.targetId) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        message: 'sourceId 与 targetId 不能是同一条记忆（自合并无意义）',
      });
    }
    const [source, target] = await Promise.all([
      this.findMemoryRowOrThrow(args.sourceId),
      this.findMemoryRowOrThrow(args.targetId),
    ]);
    const execTeamId = await this.resolveExecTeamId(exec);
    assertTeamScopedMemoryRow(source, execTeamId);
    assertTeamScopedMemoryRow(target, execTeamId);
    // claim 与计数转移都发生在同一事务内：claim 失败则整体回滚，target 不受影响。
    const transferredRef = await this.prisma.$transaction(async (tx) => {
      // 条件 claim（`deletedAt: null`）是并发的唯一裁决点：两个以同一 source 进入的
      // 并发 merge 只有一个能拿到 count=1，输家整体回滚——否则两次都通过事务外的软删
      // 前置检查 → target 被转移 2N 次。
      const claim = await tx.memory.updateMany({
        where: { id: source.id, deletedAt: null },
        data: { mergedIntoId: target.id, deletedAt: new Date() },
      });
      if (claim.count === 0) {
        // 与本方法文档「source 已归档再合并即命中此路径」同口径：对调用方该行已不存在，
        // 且重试无意义（已被另一请求认领），故 404 而非 409。
        throw new NotFoundException({
          code: MEMORY_ERRORS.MEMORY_NOT_FOUND,
          message: '记忆条目已被归档或合并（并发合并已由另一请求认领）',
        });
      }
      // 转移量在事务内、claim 之后读：此刻 source 已被本事务独占（他人 claim 必为 0），
      // 读到的 refCount 含 claim 前已提交的并发 +1（memory_list 命中计数），
      // 事务外读会把这部分增量丢掉。
      const claimed = await tx.memory.findUnique({
        where: { id: source.id },
        select: { refCount: true },
      });
      const amount = claimed?.refCount ?? 0;
      await tx.memory.update({
        where: { id: target.id },
        data: { refCount: { increment: amount } },
      });
      return amount;
    });
    return { merged: true, targetId: target.id, transferredRef };
  }

  /** 记忆行定位（不存在或已软删 → 404 MEMORY_NOT_FOUND；memory_update 同款口径）。 */
  private async findMemoryRowOrThrow(memoryId: string) {
    const row = await this.prisma.memory.findUnique({
      where: { id: memoryId },
    });
    if (!row || row.deletedAt) {
      throw new NotFoundException({
        code: MEMORY_ERRORS.MEMORY_NOT_FOUND,
        message: '记忆条目不存在',
      });
    }
    return row;
  }

  /** 执行上下文的团队 id（team 维度直接取；task 维度取任务归属团队，无团队 → null）。 */
  private async resolveExecTeamId(exec: ExecContext): Promise<string | null> {
    if (exec.kind === 'team') {
      return exec.teamId;
    }
    const task = await this.prisma.task.findUnique({
      where: { id: exec.taskId },
      select: { teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    return task.teamId ?? null;
  }

  /**
   * team_view：团队实时视图（只读；task-4 扩展为任务/团队双作用域 + 外部用户档案）。
   *
   * 与 task_context 的差异增量：会话实时状态（sessionStatus/sessionId，复用
   * toTaskDto instances 构造逻辑）+ 全量角色视图 + 外部渠道用户档案 externalUsers。
   *
   * 1. 上下文（双作用域）：taskId 优先（团队由任务归属推导）；无 taskId 时 teamId
   *    走团队维度；两者都缺 → 400（明确提示「任务内传 taskId / 团队直聊传 teamId」）。
   *    tm_/t_ 前缀误传、跨任务/跨团队、冒充校验沿用 resolveExecContext
   *    （内部 assertWorkerTask / assertWorkerTeam），与 team-free 工具同一套语义。
   * 2. 团队可见性：任务未归属团队（teamId=null）→ members/externalUsers 均为空。
   * 3. 并行查：团队主成员标注、未删除席位（含角色）、团队外部用户目录摘要
   *    （listTeamExternalUsers：只含有消息的外部用户，最近发言倒序 ≤50）。
   * 4. 返回 {taskId, teamId, pendingReceipts, members, externalUsers}；team 模式
   *    pendingReceipts 恒零（无任务账本）。
   */
  /**
   * my_groups：列出**当前 Agent** 所属的全部团队群聊（只读，无副作用）。
   *
   * 解决缺口（2026-11-16 用户实测）：agent 被问「你能看到几个群」时没有工具可枚举，
   * 只能依赖系统提示里注入的那一条，于是回答「当前没有提供列出全部群聊的工具」。
   *
   * 身份解析：显式 `selfInstanceId` 优先，否则按 `ctx.workerId` 的最近会话推断席位；
   * 再经 `team_members.member_id` 展开成该**人**在所有团队的席位（一个成员可加入多个群）。
   */
  async myGroups(
    ctx: PlatformMcpContext,
    args: { selfInstanceId?: string; selfSessionId?: string },
  ): Promise<{
    groups: Array<{
      teamId: string;
      teamName: string | null;
      /**
       * 你在**该团队**的席位 id（tmm_）。
       *
       * ⚠️ 字段刻意不叫 `selfInstanceId`：本工具列的是「你在每个群分别是谁」，
       * 而调其它工具时要传的 `selfInstanceId` 是**当前会话所属的那一个**。
       * 把这里的 seatId 拿去当 `selfInstanceId` 会因「不是该团队的会话成员」被 403
       * （2026-11-16 线上 agent 实测踩坑）。
       */
      seatId: string;
      alias: string | null;
      seq: number;
      groupChannelId: string | null;
    }>;
  }> {
    let selfId = args.selfInstanceId?.trim() || null;
    /**
     * 本工具在只读白名单里 ⇒ 控制器**不做** selfSessionId 解析。这里自己补一次，
     * 否则 agent 传会话 id 会被静默忽略（而其它工具都支持，行为不一致）。
     */
    const sessionRef = (args.selfSessionId ?? '').trim();
    if (sessionRef) {
      const bySession = await this.resolveMemberBySession(sessionRef, {
        bindMemberId: args.selfInstanceId,
      });
      if (!bySession) {
        throw new NotFoundException(
          `无法识别会话 ${sessionRef}（支持 s_ 平台主键 / ses_ 引擎会话 id）`,
        );
      }
      if (!bySession.memberId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message:
            `会话 ${sessionRef} 尚未绑定平台成员；` +
            '请同时传 selfInstanceId（平台成员 id，mbr_ 前缀）完成绑定。',
        });
      }
      selfId = bySession.memberId;
    }
    if (!selfId) {
      try {
        const sess = await (this.prisma as any).session.findFirst({
          where: { workerId: ctx.workerId },
          orderBy: { updatedAt: 'desc' },
          select: { teamMemberId: true },
        });
        selfId = (sess?.teamMemberId as string | null) ?? null;
      } catch {
        selfId = null;
      }
    }
    if (!selfId) {
      throw new BadRequestException(
        '无法解析你的实例 id：请显式传 selfInstanceId（tmm_ 前缀，可经 my_profile 或团队名册查询）',
      );
    }
    /**
     * 身份入参（2026-11-17）：`mbr_`（平台成员）直接展开成**该成员在所有团队的席位**；
     * `tmm_`（席位）沿用旧语义（找到它所属成员后同样展开）。
     *
     * 本工具是只读白名单工具、控制器不做身份归一，必须自己兼容两种前缀。
     */
    let memberId: string | null = null;
    let seats: Array<{
      id: string;
      alias: string | null;
      seq: number;
      teamId: string;
      memberId?: string | null;
    }>;
    if (selfId.startsWith('mbr_')) {
      memberId = selfId;
      seats = await (this.prisma as any).teamMember.findMany({
        where: { memberId: selfId },
        select: { id: true, alias: true, seq: true, teamId: true },
        orderBy: { seq: 'asc' },
      });
      if (seats.length === 0) {
        throw new NotFoundException(`成员 ${selfId} 不在任何团队中`);
      }
    } else {
      const seat = await (this.prisma as any).teamMember.findUnique({
        where: { id: selfId },
        select: {
          id: true,
          alias: true,
          seq: true,
          teamId: true,
          memberId: true,
        },
      });
      if (!seat) {
        throw new NotFoundException(`实例 ${selfId} 不存在或不属于任何团队`);
      }
      memberId = seat.memberId ?? null;
      seats = memberId
        ? await (this.prisma as any).teamMember.findMany({
            where: { memberId },
            select: { id: true, alias: true, seq: true, teamId: true },
            orderBy: { seq: 'asc' },
          })
        : [seat];
    }
    const groups: Array<{
      teamId: string;
      teamName: string | null;
      seatId: string;
      alias: string | null;
      seq: number;
      groupChannelId: string | null;
    }> = [];
    for (const s of seats) {
      const [team, groupChannel] = await Promise.all([
        (this.prisma as any).team
          .findUnique({ where: { id: s.teamId }, select: { name: true } })
          .catch(() => null),
        (this.prisma as any).chatChannel
          .findFirst({
            where: {
              teamId: s.teamId,
              type: CHANNEL_TYPE.team_group,
              deletedAt: null,
            },
            select: { id: true },
          })
          .catch(() => null),
      ]);
      groups.push({
        teamId: s.teamId,
        teamName: team?.name ?? null,
        seatId: s.id,
        alias: s.alias,
        seq: s.seq,
        groupChannelId: groupChannel?.id ?? null,
      });
    }
    return { groups };
  }

  // ==================================================================
  // 平台反馈（platform-feedback：feedback_report / feedback_list 白名单工具）
  // ==================================================================

  /** 反馈服务统一取用（未装配 → 503，与 requireSkillsService 同口径）。 */
  private requireFeedbackService(action: string) {
    if (!this.feedbackService) {
      throw new ServiceUnavailableException(`反馈服务未就绪，无法${action}`);
    }
    return this.feedbackService;
  }

  /**
   * feedback_report：上报一条平台反馈。
   *
   * 白名单工具 ⇒ controller 不做归属解析/岗位门；上报者身份由
   * {@link resolveFeedbackReporter} best-effort 自解析（解析失败不阻断——
   * 反馈通道自身绝不能因身份问题 fail）。taskId/teamId 仅溯源用：给了就
   * 校验存在性（不存在 400 并提示可省略），不给不查——**不做归属校验**
   * （平台级反馈不绑定任务/团队上下文）。
   */
  async feedbackReport(
    ctx: PlatformMcpContext,
    args: {
      category: string;
      target?: string;
      severity?: string;
      title: string;
      content: string;
      evidence?: string;
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      selfSessionId?: string;
    },
  ): Promise<{
    feedbackId: string;
    status: 'created' | 'duplicate';
    existing?: { id: string; title: string; status: string; createdAt: Date };
  }> {
    const service = this.requireFeedbackService('上报反馈');
    const reporter = await this.resolveFeedbackReporter(ctx, args);
    const taskId = await this.assertSoftContextRef(args.taskId, 'task');
    const teamId = await this.assertSoftContextRef(args.teamId, 'team');
    return service.report({
      category: args.category,
      target: args.target ?? null,
      severity: args.severity ?? null,
      title: args.title,
      content: args.content,
      evidence: args.evidence ?? null,
      teamId,
      taskId,
      sessionId: reporter.sessionId,
      createdBy: reporter.createdBy,
      sourceType: 'agent',
      sourceAgentId: reporter.sourceAgentId,
      sourceInstanceId: reporter.sourceInstanceId,
    });
  }

  /** feedback_list：检索平台反馈（上报前查重 + 查看处理进展；只读）。 */
  async feedbackList(
    _ctx: PlatformMcpContext,
    args: {
      status?: string;
      category?: string;
      severity?: string;
      target?: string;
      query?: string;
      taskId?: string;
      limit?: number;
    },
  ): Promise<{
    items: unknown[];
    total: number;
  }> {
    const service = this.requireFeedbackService('检索反馈');
    const pageSize = Math.min(Math.max(args.limit ?? 20, 1), 50);
    const result = await service.findAll({
      status: args.status,
      category: args.category,
      severity: args.severity,
      target: args.target,
      query: args.query,
      taskId: args.taskId,
      page: 1,
      pageSize,
    });
    return { items: result.items, total: result.total };
  }

  /**
   * 上报者身份 best-effort 自解析（白名单工具专用，my_groups 同模式但**永不抛错**）：
   * 1. `selfSessionId`（s_/ses_）→ 精确会话；否则回退 worker 最近会话；
   * 2. 身份 id：显式 `selfInstanceId`（tmm_/mbr_）优先，否则会话 teamMemberId；
   * 3. tmm_ → 席位反查 agentId；mbr_ → 成员反查 agentId。
   * 任何一步失败都只降级（字段留空），不阻断上报。
   */
  private async resolveFeedbackReporter(
    ctx: PlatformMcpContext,
    args: { selfInstanceId?: string; selfSessionId?: string },
  ): Promise<{
    sessionId: string | null;
    createdBy: string | null;
    sourceAgentId: string | null;
    sourceInstanceId: string | null;
  }> {
    const out = {
      sessionId: null as string | null,
      createdBy: null as string | null,
      sourceAgentId: null as string | null,
      sourceInstanceId: null as string | null,
    };
    try {
      const sessionRef = (args.selfSessionId ?? '').trim();
      let sess: { id: string; teamMemberId: string | null } | null = null;
      if (sessionRef) {
        sess = await (this.prisma as any).session.findFirst({
          where: sessionRef.startsWith('ses_')
            ? { instanceRef: sessionRef }
            : { id: sessionRef },
          select: { id: true, teamMemberId: true },
        });
      }
      if (!sess) {
        sess = await (this.prisma as any).session.findFirst({
          where: { workerId: ctx.workerId },
          orderBy: { updatedAt: 'desc' },
          select: { id: true, teamMemberId: true },
        });
      }
      if (sess) out.sessionId = sess.id;
      const identityId =
        (args.selfInstanceId ?? '').trim() ||
        (sess?.teamMemberId as string | null) ||
        null;
      if (!identityId) return out;
      out.createdBy = identityId;
      if (identityId.startsWith('tmm_')) {
        const seat = await (this.prisma as any).teamMember.findUnique({
          where: { id: identityId },
          select: { agentId: true },
        });
        if (seat) {
          out.sourceAgentId = seat.agentId ?? null;
          out.sourceInstanceId = identityId;
        }
      } else if (identityId.startsWith('mbr_')) {
        const member = await (this.prisma as any).member.findUnique({
          where: { id: identityId },
          select: { agentId: true },
        });
        if (member) out.sourceAgentId = member.agentId ?? null;
      }
    } catch {
      // best-effort：解析失败保持空值，上报继续（createdBy 可空见 schema 域注释）
    }
    return out;
  }

  /**
   * 溯源上下文软校验（feedback 专用）：给了 id 就校验存在性（不存在 400，
   * 提示可省略），不给返回 null；**不做归属校验**（平台级反馈不绑定上下文）。
   */
  private async assertSoftContextRef(
    ref: string | undefined,
    kind: 'task' | 'team',
  ): Promise<string | null> {
    const id = (ref ?? '').trim();
    if (!id) return null;
    const exists =
      kind === 'task'
        ? await this.prisma.task.findUnique({
            where: { id },
            select: { id: true },
          })
        : await this.prisma.team.findUnique({
            where: { id },
            select: { id: true },
          });
    if (!exists) {
      if (kind === 'task') {
        throw new BadRequestException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: `taskId 不存在：${id}（溯源上下文可选，不关联请省略 taskId）`,
        });
      }
      throw new NotFoundException(
        `团队不存在：${id}（溯源上下文可选，不关联请省略 teamId）`,
      );
    }
    return id;
  }

  /**
   * search：统一检索平台已有知识（search 域 P0，只读工具）。
   *
   * 恒放行白名单工具（controller 跳过岗位门/归属解析），**权限过滤在本 handler 内完成**：
   * 1) 调用方身份复用既有解析链（taskId/teamId/selfInstanceId/selfSessionId）：
   *    - 双空时按 selfSessionId → 成员，再走 resolveToolCallerWithContext（fail-closed）；
   *    - taskId/teamId 提供时走 resolveExecContext（防冒充/跨任务，同其他工具口径）；
   * 2) 以调用方席位/成员推导可见团队 + 岗位，作为检索 scope（越权 teamId → 403）；
   * 3) 调用 SearchService.search（服务端确定性检索，不调 LLM）。
   */
  async search(
    ctx: PlatformMcpContext,
    args: {
      query: string;
      types?: string[];
      teamId?: string;
      taskId?: string;
      tags?: string[];
      limit?: number;
      selfInstanceId?: string;
      selfSessionId?: string;
    },
  ) {
    if (!this.searchService) {
      throw new ServiceUnavailableException({
        code: 'SEARCH_UNAVAILABLE',
        message: '检索服务未装配',
      });
    }
    let selfInstanceId = args.selfInstanceId;
    if (!selfInstanceId && args.selfSessionId) {
      const bySession = await this.resolveMemberBySession(args.selfSessionId);
      if (!bySession?.memberId) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message:
            `无法识别会话 ${args.selfSessionId}（或会话尚未绑定平台成员），拒绝检索；` +
            '可显式传 taskId/teamId 或 selfInstanceId 后重试。',
        });
      }
      selfInstanceId = bySession.memberId;
    }
    const resolved = await this.resolveToolCallerWithContext(ctx, {
      taskId: args.taskId,
      teamId: args.teamId,
      selfInstanceId,
    });
    const workspaceId =
      getTenantContext()?.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT;
    let teamId = args.teamId;
    if (!teamId && args.taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: args.taskId },
        select: { teamId: true },
      });
      teamId = task?.teamId ?? undefined;
    }
    const scope = await this.searchService.resolveAgentScope(
      resolved.callerId,
      workspaceId,
    );
    return this.searchService.search(scope, {
      query: args.query,
      types: args.types,
      teamId,
      taskId: args.taskId,
      tags: args.tags,
      limit: args.limit,
    });
  }

  async teamView(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      externalUserName?: string;
      selfInstanceId?: string;
    },
  ): Promise<{
    taskId: string | null;
    teamId: string | null;
    pendingReceipts: { pending: number; total: number };
    members: Array<{
      id: string;
      agentId: string;
      alias: string | null;
      role: string | null;
      seq: number;
      main: boolean;
      sessionStatus: string | null;
      sessionId: string | null;
    }>;
    /** 外部渠道用户档案（只含该团队群聊里发过消息的用户；最近发言倒序 ≤50）。 */
    externalUsers: ExternalUserDirectoryItem[];
  }> {
    const hasTaskId = typeof args.taskId === 'string' && args.taskId.length > 0;
    const hasTeamId = typeof args.teamId === 'string' && args.teamId.length > 0;
    if (!hasTaskId && !hasTeamId) {
      // 双空：controller 的双空回填若也没解析出上下文，才会走到这里——
      // 报错必须告诉模型「该补哪个参数」，而不是笼统的「需要任务上下文」。
      throw new BadRequestException(
        '该工具需要任务或团队上下文：任务内请传 taskId，团队直聊请传 teamId（至少传一个）',
      );
    }
    // 任务/团队双作用域解析：tm_/t_ 前缀误传 400 + taskId 优先 + 归属/防冒充校验。
    const exec = await this.resolveExecContext(ctx, {
      ...(hasTaskId ? { taskId: args.taskId } : {}),
      ...(hasTeamId ? { teamId: args.teamId } : {}),
      // 2026-11-17：身份必须透传，否则多会话 worker 上恒 403（agent 已实测）
      ...(args.selfInstanceId ? { selfInstanceId: args.selfInstanceId } : {}),
    });
    let taskId: string | null = null;
    let viewTeamId: string | null = null;
    if (exec.kind === 'task') {
      const task = await this.prisma.task.findUnique({
        where: { id: exec.taskId },
        select: { id: true, teamId: true },
      });
      if (!task) {
        // assertWorkerTask 内 teamIdOfTask 已对不存在任务抛 404；此处防并发删除窗口。
        throw new NotFoundException({
          code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
          message: '任务不存在',
        });
      }
      taskId = exec.taskId;
      viewTeamId = (task as { teamId?: string | null }).teamId ?? null;
    } else {
      viewTeamId = exec.teamId;
    }
    const [viewTeam, agentRows, externalUsers] = await Promise.all([
      viewTeamId
        ? this.prisma.team.findUnique({
            where: { id: viewTeamId },
            select: { mainAgentMemberId: true },
          })
        : Promise.resolve(null),
      viewTeamId
        ? this.prisma.teamMember.findMany({
            where: { teamId: viewTeamId },
            orderBy: [{ agentId: 'asc' }, { seq: 'asc' }],
            select: {
              id: true,
              agentId: true,
              alias: true,
              seq: true,
              agent: { select: { name: true } },
              role: { select: { key: true, name: true } },
            },
          })
        : Promise.resolve([]),
      viewTeamId
        ? listTeamExternalUsers(this.prisma, viewTeamId, {
            keyword: args.externalUserName ?? null,
            limit: 50,
          })
        : Promise.resolve([] as ExternalUserDirectoryItem[]),
    ]);
    const viewMainId =
      (viewTeam as { mainAgentMemberId?: string | null } | null)
        ?.mainAgentMemberId ?? null;
    const viewSessions =
      agentRows.length > 0
        ? await this.prisma.session.findMany({
            where: {
              teamMemberId: { in: agentRows.map((r) => r.id) },
              status: { not: SESSION_STATUS.archived },
            },
            select: { id: true, status: true, teamMemberId: true },
          })
        : [];
    const viewSessionByMember = new Map(
      (viewSessions ?? []).map((x: any) => [x.teamMemberId, x]),
    );
    return {
      taskId,
      teamId: viewTeamId,
      // todo5 待回执看板口径（31 篇 §3.4）：n/N 计数，仅计数不做分析页；
      // team 模式无任务账本 → 恒零。
      pendingReceipts: taskId
        ? await this.pendingReceiptCounts(taskId)
        : { pending: 0, total: 0 },
      members: agentRows.map((r) => {
        const vs = viewSessionByMember.get(r.id) as
          { id: string; status: string } | undefined;
        return {
          id: r.id,
          agentId: r.agentId,
          alias: r.alias,
          // D1：字段名保留，值为成员绑定角色的机器键 `AgentRole.key`；未绑 → null。
          role: roleKeyOf(r as { role?: { key: string; name: string } | null }),
          seq: r.seq,
          main: r.id === viewMainId,
          sessionStatus: vs?.status ?? null,
          sessionId: vs?.id ?? null,
        };
      }),
      externalUsers,
    };
  }

  /**
   * my_profile：自身 Agent 配置视图（只读，vteam-team-collaboration Todo 3）。
   * 返回生效能力点 effectivePermission（唯一事实来源 = `AgentRole.capabilities`，与 live
   * enforcement `assertToolAllowed` 同源；缺失键 ⇒ 允许）+ 任务实例别名/序号/工作目录/
   * 默认模型；prompt 仅返回前 500 字符摘要（promptTruncated 标记），不暴露完整提示词。
   * 1. 归属校验（selfInstanceId 必填，返回活跃成员 id）。
   * 2. 团队成员（含 agent/role 关联）查自身配置；缺失或不在任务团队 → 404。
   */
  /* ------------------------------------------------------------------ */
  /* 合并工具分派（2026-12 工具收敛）：按 action 路由到对应原子方法。      */
  /* 原子方法签名/校验保持原样；本层只做路由与字段改名。                   */
  /* ------------------------------------------------------------------ */

  async issue(
    ctx: PlatformMcpContext,
    args: {
      action: 'create' | 'list' | 'get' | 'update' | 'transition';
      transition?: 'start' | 'resolve' | 'close' | 'reopen' | 'reject';
    },
  ): Promise<unknown> {
    switch (args.action) {
      case 'create':
        return this.issueCreate(ctx, args as never);
      case 'list':
        return this.issueList(ctx, args as never);
      case 'get':
        return this.issueGet(ctx, args as never);
      case 'update':
        return this.issueUpdate(ctx, args as never);
      case 'transition':
        return this.issueTransition(ctx, {
          ...args,
          action: args.transition,
        } as never);
    }
  }

  async memory(
    ctx: PlatformMcpContext,
    args: { action: 'save' | 'list' | 'update' },
  ): Promise<unknown> {
    switch (args.action) {
      case 'save':
        return this.memorySave(ctx, args as never);
      case 'list':
        return this.memoryList(ctx, args as never);
      case 'update':
        return this.memoryUpdate(ctx, args as never);
    }
  }

  async memoryMaintain(
    ctx: PlatformMcpContext,
    args: { action: 'archive' | 'merge' },
  ): Promise<unknown> {
    switch (args.action) {
      case 'archive':
        return this.memoryArchive(ctx, args as never);
      case 'merge':
        return this.memoryMerge(ctx, args as never);
    }
  }

  async skill(
    ctx: PlatformMcpContext,
    args: { action: 'create' | 'list' | 'get' | 'update' | 'delete' },
  ): Promise<unknown> {
    switch (args.action) {
      case 'create':
        return this.skillCreate(ctx, args as never);
      case 'list':
        return this.skillList(ctx, args as never);
      case 'get':
        return this.skillGet(ctx, args as never);
      case 'update':
        return this.skillUpdate(ctx, args as never);
      case 'delete':
        return this.skillDelete(ctx, args as never);
    }
  }

  async hook(
    ctx: PlatformMcpContext,
    args: { action: 'register' | 'cancel' },
  ): Promise<unknown> {
    switch (args.action) {
      case 'register':
        return this.hookRegister(ctx, args as never);
      case 'cancel':
        return this.hookCancel(ctx, args as never);
    }
  }

  async feedback(
    ctx: PlatformMcpContext,
    args: { action: 'report' | 'list' },
  ): Promise<unknown> {
    switch (args.action) {
      case 'report':
        return this.feedbackReport(ctx, args as never);
      case 'list':
        return this.feedbackList(ctx, args as never);
    }
  }

  async myProfile(
    ctx: PlatformMcpContext,
    args: { taskId: string; selfInstanceId?: string },
  ): Promise<{
    taskId: string;
    instanceId: string;
    agentId: string;
    name: string;
    role: string | null;
    alias: string | null;
    seq: number;
    workDir: string | null;
    defaultModelId: string | null;
    /**
     * **岗位（Role）**的生效能力点矩阵——平台 `vteam_*` 工具权威（唯一事实来源）：
     * 直接取 `AgentRole.capabilities`，与 live enforcement（`assertToolAllowed`）同源。
     * 形状 `Record<string, boolean>`（业务能力点键 → 是否允许）；**缺失键 ⇒ 允许**
     * （default-allow），显式 `false` ⇒ 拒绝。未绑岗位时为 null（调用方回退提示词边界）。
     * 2026-09-21 capability model：本字段不再取执行 Agent 的策略；引擎原生层
     * （edit/read/bash/task）仍由 worker injector 的 `buildAgentPolicies` 注入，不在此。
     */
    effectivePermission: {
      roleId: string;
      roleKey: string;
      capabilities: Record<string, boolean>;
    } | null;
    /** 调用方 opencode agent 名（`vteam-<role>`，无 role 回退 agentKey）。 */
    agentName: string;
    promptSummary: string;
    promptTruncated: boolean;
    /** 你所属的全部团队群聊（原 vteam_my_groups，2026-12 并入本工具；恒放行）。 */
    groups: Array<{
      teamId: string;
      teamName: string | null;
      seatId: string;
      alias: string | null;
      seq: number;
      groupChannelId: string | null;
    }>;
  }> {
    const instanceId = await this.assertWorkerTask(
      ctx,
      args.taskId,
      args.selfInstanceId,
    );
    const profileTeamId = await this.teamIdOfTask(args.taskId);
    const member = await this.prisma.teamMember.findFirst({
      where: { id: instanceId },
      select: {
        id: true,
        teamId: true,
        agentId: true,
        alias: true,
        seq: true,
        workDir: true,
        agent: {
          select: {
            id: true,
            name: true,
            agentKey: true,
            prompt: true,
            defaultModelId: true,
          },
        },
        role: {
          select: { id: true, key: true, name: true, capabilities: true },
        },
      },
    });
    if (!member || (profileTeamId && member.teamId !== profileTeamId)) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: `实例 ${instanceId} 不在任务团队中`,
      });
    }
    const profile = member;
    const prompt = profile.agent.prompt;
    const truncated = prompt.length > 500;
    const roleKey = roleKeyOf(profile);
    const roleCapabilities =
      profile.role?.capabilities !== null &&
      typeof profile.role?.capabilities === 'object' &&
      !Array.isArray(profile.role.capabilities)
        ? (profile.role.capabilities as Record<string, boolean>)
        : null;
    const effectivePermission =
      profile.role && roleKey
        ? {
            roleId: profile.role.id,
            roleKey,
            capabilities: roleCapabilities ?? {},
          }
        : null;
    return {
      taskId: args.taskId,
      instanceId: profile.id,
      agentId: profile.agent.id,
      name: profile.agent.name,
      // D1：`role` 字段名保留，值为成员绑定角色的机器键 `AgentRole.key`；未绑 → null。
      role: roleKey,
      alias: profile.alias,
      seq: profile.seq,
      workDir: profile.workDir,
      defaultModelId: profile.agent.defaultModelId,
      effectivePermission,
      agentName: roleKey
        ? `vteam-${roleKey}`
        : `vteam-${profile.agent.agentKey ?? 'developer'}`,
      promptSummary: truncated ? prompt.slice(0, 500) : prompt,
      promptTruncated: truncated,
      // 群聊归属是附加信息：解析失败不阻断 profile 主结果。
      groups: await this.myGroups(ctx, {
        selfInstanceId: args.selfInstanceId,
      })
        .then((r) => r.groups)
        .catch(() => []),
    };
  }

  /**
   * 任务团队归属解析：任务存在（404 否则）+ 所属团队主成员 id（tmm_；teamId 无团队
   * 或团队无主成员 → 对应 null）。供 team_add_member 任务维度解析目标团队（取 teamId；
   * mainMemberId 缺省为 null，仅作归属信息）复用。
   */
  private async findTaskTeamGate(taskId: string): Promise<{
    teamId: string | null;
    mainMemberId: string | null;
  }> {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    if (!task.teamId) {
      return { teamId: null, mainMemberId: null };
    }
    const team = await this.prisma.team.findUnique({
      where: { id: task.teamId },
      select: { mainAgentMemberId: true },
    });
    return {
      teamId: task.teamId,
      mainMemberId: team?.mainAgentMemberId ?? null,
    };
  }

  /**
   * team_add_member：申请增员（L2 自治确认门，vteam-team-collaboration Todo 8）。
   *
   * **团队级操作，与任务状态无关**（用户决策）：taskId/teamId 仅用于定位**调用方身份**与
   * **目标团队**（agent 在任务会话内调用时通常传 taskId，双空时按 worker 最近会话回填），
   * 不构成执行路径分流。归属校验经 resolveExecContext 统一完成（assertWorkerTask /
   * assertWorkerTeam，防冒充/跨任务）。目标团队：任务维度取任务归属 teamId
   * （findTaskTeamGate，任务不存在 → 404），团队维度直接用 exec.teamId；解析不到团队
   * （如未归属团队的任务）→ 400，绝不静默继续。
   * 幂等（已加入 400 / pending 重复申请 409，均按解析出的团队作用域键 team:<teamId>）→
   * createForPlatform 创建平台确认请求（question=「是否确认」，options=['确认','拒绝']，
   * content.source='platform'；恒以团队作用域落库）。
   * 身份门禁（原「仅主成员」403）已移除：调用权限由调用方 ROLE 的 toolAllows 决定，
   * 任何被授权的角色实例均可发起；发起者以 exec.callerId（= 绑定的 selfInstanceId）
   * 记入 content.requesterInstanceId，供 question_confirm 的自批校验拒绝本人确认。
   * 确认后 onResolved 钩子执行 handleTeamAddResolved → teamsService.addMember（恒团队级；
   * 「{alias} 已加入团队」群系统消息由 TeamsService 自行落库，本工具不写 task_event）。
   */
  async teamAddMember(
    ctx: PlatformMcpContext,
    args: {
      taskId?: string;
      teamId?: string;
      selfInstanceId?: string;
      agentId: string;
      alias?: string;
      workDir?: string;
    },
  ): Promise<{
    requestId: string;
    taskId: string;
    agentId: string;
    alias: string;
  }> {
    const exec = await this.resolveExecContext(ctx, args);
    const callerId = exec.callerId;

    const addTeamId =
      exec.kind === 'team'
        ? exec.teamId
        : (await this.findTaskTeamGate(exec.taskId)).teamId;
    if (!addTeamId) {
      throw new BadRequestException(
        '无法解析目标团队：该任务未归属任何团队；增员是团队级操作，请传 teamId 或在团队会话内调用',
      );
    }
    // 作用域键：恒为团队作用域（与 createForPlatform 团队维度落库口径一致）。
    const scopeKey = `team:${addTeamId}`;

    const agentRow = await this.prisma.agent.findUnique({
      where: { id: args.agentId },
      select: { id: true, name: true },
    });
    if (!agentRow) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: `Agent ${args.agentId} 不存在`,
      });
    }

    const existing = await this.prisma.teamMember.findFirst({
      where: { teamId: addTeamId, agentId: args.agentId },
      select: { id: true },
    });
    if (existing) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.AGENT_ALREADY_IN_TEAM,
        message: `Agent ${agentRow.name} 已在团队中，无需重复申请`,
      });
    }

    const pendingRows = await this.prisma.agentQuestion.findMany({
      where: { taskId: scopeKey, status: AGENT_QUESTION_STATUS.PENDING },
      select: { requestId: true, content: true },
    });
    const dupPending = pendingRows.some((r) => {
      const content = (r.content ?? {}) as {
        source?: string;
        action?: string;
        agentId?: string;
      };
      return (
        content.source === 'platform' &&
        content.action === 'team_add_member' &&
        content.agentId === args.agentId
      );
    });
    if (dupPending) {
      throw new ConflictException({
        code: PLATFORM_MCP_ERRORS.PENDING_APPLICATION,
        message: `Agent ${agentRow.name} 已有待确认的增员申请，请等待确认结果`,
      });
    }

    const explicitAlias = args.alias?.trim() || null;
    const alias = explicitAlias ?? agentRow.name;
    const aliasText = alias !== agentRow.name ? `（别名 ${alias}）` : '';
    const question = aliasText
      ? `申请将 ${agentRow.name}${aliasText}加入团队，是否确认？`
      : `申请将 ${agentRow.name} 加入团队，是否确认？`;
    const created = await this.questionsService.createForPlatform(
      '',
      {
        question,
        header: '团队增员确认',
        options: ['确认', '拒绝'],
      },
      {
        agentId: args.agentId,
        teamId: addTeamId,
        requesterInstanceId: callerId,
        onResolved: async (resolved) => {
          await this.handleTeamAddResolved({
            teamId: addTeamId,
            agentId: args.agentId,
            alias: explicitAlias ?? undefined,
            workDir: args.workDir,
            answers: resolved.answers,
            actor: resolved.actor,
          });
        },
      },
    );
    this.logger.log(
      `[team-add] 成员 ${callerId} 申请增员 scope=${scopeKey} agent=${args.agentId} requestId=${created.requestId}`,
    );
    return {
      requestId: created.requestId,
      taskId: scopeKey,
      agentId: args.agentId,
      alias,
    };
  }

  /**
   * secret_command：阻塞式敏感命令执行（sensitive-command-tool todo 6）。
   *
   * **本工具与托管模式无关**（用户决策 2026-09-29）：链路上**没有**托管门，任何
   * agent 都能发起，托管开关开或关都照常弹窗。理由是这类工具本身就需要**用户强制
   * 输入密钥**——托管模式开了之后，主 Agent 也决定不了用户会输什么；托管的「交主
   * Agent 确认」语义管不到这个环节。
   *
   * 链路：入参校验（400）→ **归属解析**（团队/任务双维度，403/400）
   * → worker 行存在（503）→ 会话定位（403）→
   * 单会话 in-flight 门（409，**带上一次在飞请求的实时状态**）
   * → `createSecretForPlatform` 创建 secret_input 问题并阻塞等待
   * （输入预算 540s，期间每 60s `keepAliveSession` 重臂静默看门狗与 durable
   * deadline，settle 即 `clearInterval`）→ 客户端断开/输入超时 → 取消 pending
   * 问题（不执行）→ 用户提供值 → `workerClient.runSecretCommand`（显式
   * timeout = 命令超时 + 5s）→ 组装脱敏 envelope。
   *
   * 泄露面：明文只存在于本方法栈帧与 worker 请求体；不写日志、不进异常 message、
   * 不进 envelope（worker 回包再做一次精确值替换 + 32KB 截断兜底）。
   */
  async secretCommand(
    ctx: PlatformMcpContext,
    args: {
      teamId?: string;
      taskId?: string;
      selfInstanceId?: string;
      command: string;
      variables: Array<{
        name: string;
        label?: string;
        secret?: boolean;
        required?: boolean;
      }>;
      cwd?: string;
      timeoutSec?: number;
      title?: string;
      reason?: string;
    },
    signal?: AbortSignal,
  ): Promise<SecretCommandEnvelope> {
    const template = args.command;
    const { variables, timeoutMs, cwd } = this.validateSecretCommandArgs(args);

    // 归属：teamId 为主、taskId 为可选标注（is_0000000001 问题 1）。复用
    // resolveExecContext —— 与其余工具同一套绑定校验，不新增第二套逻辑。
    const exec = await this.resolveExecContext(ctx, {
      ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
      selfInstanceId: args.selfInstanceId,
    });
    const callerId = exec.callerId;
    const teamId =
      exec.kind === 'team' ? exec.teamId : await this.teamIdOfTask(exec.taskId);
    if (!teamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '该 worker 无此会话所属团队，禁止跨团队访问',
      });
    }
    const workerRow = await this.prisma.worker.findUnique({
      where: { id: ctx.workerId },
      select: { id: true, capabilities: true },
    });
    if (!workerRow) {
      throw new ServiceUnavailableException({
        code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_UNAVAILABLE,
        message: '执行该命令的 worker 不存在，无法执行敏感命令',
      });
    }
    const session = await this.prisma.session.findFirst({
      where: {
        teamId,
        workerId: ctx.workerId,
        teamMemberId: callerId,
      },
      select: { id: true, agentId: true, instanceRef: true },
    });
    if (!session) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '该 worker 无绑定团队会话，禁止跨会话访问',
      });
    }
    const sessionKey = session.id;
    const inflight = this.secretCommandInflight.get(sessionKey);
    if (inflight) {
      throw new ConflictException({
        code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_CONFLICT,
        message: this.describeSecretConflict(inflight),
      });
    }
    const requestId = `secmd_${randomUUID()}`;
    const live: SecretCommandInflight = {
      requestId,
      startedAt: Date.now(),
      phase: 'awaiting_input',
    };
    this.secretCommandInflight.set(sessionKey, live);
    // keepalive 横跨「等待输入 + 执行」两段：settle（含异常）即 clearInterval。
    const keepAliveTimer = setInterval(() => {
      void this.keepAliveSession(sessionKey);
    }, SECRET_COMMAND_KEEPALIVE_MS);
    keepAliveTimer.unref?.();
    this.logger.log(
      `[secret-command] 发起 scope=${exec.kind} task=${exec.kind === 'task' ? exec.taskId : '-'} team=${teamId} session=${sessionKey} caller=${callerId} vars=${variables.length} command_timeout=${timeoutMs}ms client_floor=${SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS}ms request=${requestId}`,
    );
    try {
      const wait = await this.awaitSecretInput({
        signal,
        taskId: exec.kind === 'task' ? exec.taskId : '',
        teamId,
        requesterInstanceId: callerId,
        sessionKey,
        agentId: session.agentId ?? '',
        template,
        variables,
        reason: args.reason,
      });
      const provided =
        wait.kind === 'hook' &&
        wait.outcome === 'provided' &&
        wait.secrets !== null;
      if (!provided) {
        const status: SecretCommandEnvelope['status'] =
          wait.kind === 'input_timeout' ? 'input_timeout' : 'cancelled';
        this.logger.log(
          `[secret-command] 未执行 session=${sessionKey} status=${status} request=${requestId} ${secretCommandLayerTag(
            wait.kind === 'input_timeout'
              ? SECRET_COMMAND_TIMEOUT_LAYER.INPUT_BUDGET
              : SECRET_COMMAND_TIMEOUT_LAYER.SERVER_HOLD,
          )}`,
        );
        return this.secretEnvelope({
          status,
          command: template,
          variables,
          provided: false,
          secrets: null,
          timeoutLayer:
            wait.kind === 'input_timeout'
              ? SECRET_COMMAND_TIMEOUT_LAYER.INPUT_BUDGET
              : null,
        });
      }
      if (signal?.aborted === true) {
        // 客户端在「已收到值」与「下发执行」之间断开：不下发，杜绝幽灵执行。
        this.logger.log(
          `[secret-command] 客户端已断开，跳过执行 session=${sessionKey} request=${requestId}`,
        );
        return this.secretEnvelope({
          status: 'cancelled',
          command: template,
          variables,
          provided: false,
          secrets: null,
          timeoutLayer: null,
        });
      }
      const secrets = wait.secrets ?? {};
      live.phase = 'executing';
      let result: SecretCommandResult;
      try {
        result = await this.workerClient.runSecretCommand(
          { id: workerRow.id, capabilities: workerRow.capabilities },
          {
            requestId,
            commandTemplate: template,
            secrets,
            ...(cwd !== undefined ? { cwd } : {}),
            // 显式超时 = 命令超时 + 5s 裕量（绝不落回客户端默认 60s：敏感命令最长 300s，
            // 客户端据此再叠 5s 请求超时，请求恒晚于命令结束才可能被掐断）。
            timeoutMs: timeoutMs + SECRET_COMMAND_REQUEST_SLACK_MS,
            ...(exec.kind === 'task' ? { taskId: exec.taskId } : {}),
            ...(session.instanceRef ? { sessionId: session.instanceRef } : {}),
          },
        );
      } catch (err) {
        throw this.toSecretCommandError(err, secrets, timeoutMs);
      }
      this.logger.log(
        `[secret-command] 执行完成 session=${sessionKey} status=${result.status} exitCode=${result.exitCode} durationMs=${result.durationMs} request=${requestId}`,
      );
      return this.secretEnvelope({
        status: result.status,
        command: template,
        variables,
        provided: true,
        secrets,
        result,
        timeoutLayer:
          result.status === 'timeout'
            ? SECRET_COMMAND_TIMEOUT_LAYER.COMMAND_EXEC
            : null,
      });
    } finally {
      clearInterval(keepAliveTimer);
      this.secretCommandInflight.delete(sessionKey);
    }
  }

  /**
   * 409 报文（is_0000000001 问题 3）：带上一次在飞请求的实时状态。
   *
   * 绝大多数 409 是「上一次调用在客户端等待超时（-32001）后仍在服务端存活」引发的
   * 盲目重发。只回一句「已有请求在跑」会让调用方当成真冲突继续重试 → 重复执行。
   * 这里把 phase / 已持续时长 / 层次标识写进 message，并明确「禁止立即重发、
   * 先复核目标状态」。字段只含 requestId 与耗时，不含任何敏感值。
   */
  private describeSecretConflict(live: SecretCommandInflight): string {
    const elapsedSec = Math.max(
      0,
      Math.round((Date.now() - live.startedAt) / 1000),
    );
    const phaseText =
      live.phase === 'awaiting_input'
        ? '等待用户填写敏感值'
        : '已取得敏感值并在 worker 执行';
    return (
      `该会话已有一次 secret_command 正在${phaseText}（requestId=${live.requestId}，` +
      `已持续 ${elapsedSec}s，${secretCommandLayerTag(SECRET_COMMAND_TIMEOUT_LAYER.SERVER_HOLD)}）；` +
      '本次 409 不会取消上一次请求。**禁止立即重发**：若上一次是客户端等待超时（-32001）' +
      '导致，请先复核目标状态（命令副作用 / 落盘文件 / 远端凭据是否已生效），确认未执行再重试，' +
      '否则会重复执行。'
    );
  }

  /** 静默看门狗重臂（best-effort）：失败只 warn，不打断阻塞等待与执行。 */
  private async keepAliveSession(sessionKey: string): Promise<void> {
    try {
      await this.workerDispatcher.keepAliveSession(sessionKey);
    } catch (err) {
      this.logger.warn(
        `[secret-command] keepalive 失败（忽略） session=${sessionKey}：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** secret_command 入参校验（语义层；结构层在 zod schema）：任一失败 → 400。 */
  private validateSecretCommandArgs(args: {
    taskId?: string;
    teamId?: string;
    command: string;
    variables: Array<{
      name: string;
      label?: string;
      secret?: boolean;
      required?: boolean;
    }>;
    cwd?: string;
    timeoutSec?: number;
  }): {
    variables: SecretCommandVariableMeta[];
    timeoutMs: number;
    cwd?: string;
  } {
    const invalid = (message: string): BadRequestException =>
      new BadRequestException({
        code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_INVALID,
        message,
      });

    // zod refine 已拦双空，直调 service 的路径在此兜底（不依赖 schema 层）。
    if (!args.taskId && !args.teamId) {
      throw invalid('teamId 与 taskId 至少传一个（团队直聊传 teamId）');
    }
    const template = typeof args.command === 'string' ? args.command : '';
    if (template.trim().length === 0) {
      throw invalid('command 模板不能为空');
    }
    const declared = Array.isArray(args.variables) ? args.variables : [];
    const names: string[] = [];
    const variables: SecretCommandVariableMeta[] = [];
    for (const item of declared) {
      const name = typeof item?.name === 'string' ? item.name : '';
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw invalid(`变量名非法：${String(item?.name)}`);
      }
      if (names.includes(name)) {
        throw invalid(`变量名重复：${name}`);
      }
      names.push(name);
      variables.push({
        name,
        label:
          typeof item.label === 'string' && item.label.length > 0
            ? item.label
            : name,
        secret: item.secret !== false,
        required: item.required !== false,
      });
    }
    const placeholders = secretCommandPlaceholders(template);
    for (const name of placeholders) {
      if (!names.includes(name)) {
        throw invalid(`模板占位符 {{${name}}} 未在 variables 中声明`);
      }
    }
    for (const name of names) {
      if (!placeholders.has(name)) {
        throw invalid(`variables 声明的 ${name} 未出现在命令模板中`);
      }
    }

    let cwd: string | undefined;
    if (args.cwd !== undefined && args.cwd !== null) {
      const raw = String(args.cwd);
      if (raw.trim().length === 0) {
        throw invalid('cwd 不能为空串');
      }
      if (raw.includes('\0')) {
        throw invalid('cwd 含非法字符');
      }
      if (
        raw.startsWith('/') ||
        raw.startsWith('\\') ||
        /^[A-Za-z]:[\\/]/.test(raw)
      ) {
        throw invalid('cwd 必须是相对路径（绝对路径拒绝）');
      }
      if (raw.split(/[\\/]+/).some((segment) => segment === '..')) {
        throw invalid('cwd 不得包含 ..（越界拒绝）');
      }
      cwd = raw;
    }

    const timeoutSec = args.timeoutSec ?? SECRET_COMMAND_DEFAULT_TIMEOUT_SEC;
    if (
      !Number.isInteger(timeoutSec) ||
      timeoutSec < 1 ||
      timeoutSec > SECRET_COMMAND_MAX_TIMEOUT_SEC
    ) {
      throw invalid(
        `timeoutSec 须为 1~${SECRET_COMMAND_MAX_TIMEOUT_SEC} 的整数（缺省 ${SECRET_COMMAND_DEFAULT_TIMEOUT_SEC}）`,
      );
    }
    return { variables, timeoutMs: timeoutSec * 1000, cwd };
  }

  /**
   * secret_input 等待（阻塞核）：创建问题 → 起输入预算计时 → race（用户终态 /
   * 输入超时 / 客户端断开）。非 hook 终态（超时、断开）意味着问题仍 pending，
   * 此处显式取消（`secrets:null` 旁路），保证不存在幽灵执行。
   * deferred 先于创建建立：兼容钩子在 `createSecretForPlatform` 返回前同步触发。
   * keepalive 由外层统一起停（需覆盖等待与执行两段）。
   */
  private async awaitSecretInput(input: {
    signal?: AbortSignal;
    taskId: string;
    teamId: string;
    requesterInstanceId: string;
    sessionKey: string;
    agentId: string;
    template: string;
    variables: SecretCommandVariableMeta[];
    reason?: string;
  }): Promise<SecretCommandWaitOutcome> {
    let settle!: (value: SecretCommandWaitOutcome) => void;
    const outcome = new Promise<SecretCommandWaitOutcome>((resolve) => {
      settle = resolve;
    });
    let inputTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let questionId: string | null = null;
    try {
      const question = await this.questionsService.createSecretForPlatform(
        input.taskId,
        {
          template: input.template,
          variables: input.variables.map((v) => ({
            name: v.name,
            secret: v.secret,
          })),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        {
          agentId: input.agentId,
          teamId: input.teamId,
          requesterInstanceId: input.requesterInstanceId,
          onSecretResolved: async (resolved) => {
            settle({
              kind: 'hook',
              outcome: resolved.outcome,
              secrets: resolved.secrets,
            });
          },
        },
      );
      questionId = question.id;
      inputTimer = setTimeout(
        () => settle({ kind: 'input_timeout' }),
        SECRET_INPUT_BUDGET_MS,
      );
      inputTimer.unref?.();
      const signal = input.signal;
      if (signal) {
        if (signal.aborted) {
          settle({ kind: 'aborted' });
        } else {
          onAbort = () => settle({ kind: 'aborted' });
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      const result = await outcome;
      if (result.kind !== 'hook' && questionId) {
        await this.cancelSecretQuestion(questionId);
      }
      return result;
    } finally {
      if (inputTimer) clearTimeout(inputTimer);
      if (onAbort && input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
    }
  }

  /** 取消仍在 pending 的 secret 输入问题（超时/断开）：走 `secrets:null` 取消旁路。 */
  private async cancelSecretQuestion(questionId: string): Promise<void> {
    try {
      await this.questionsService.reply(questionId, { secrets: null });
    } catch (err) {
      this.logger.warn(
        `[secret-command] 取消 pending secret 输入失败（忽略） id=${questionId}：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * worker 400/409/其余 → 精确错误码（客户端只给 httpStatus，不解析响应体）。
   * 异常 message 一律先按明文值精确替换：任何外来错误文本都不得携带 secret。
   * 503 报文带 `layer=` 层次标识（问题 4）：worker 请求超时与命令本身超时是两层，
   * 不标层次时无法区分「命令跑太久」与「server→worker 链路断了」。
   */
  private toSecretCommandError(
    err: unknown,
    secrets: Record<string, string>,
    commandTimeoutMs: number,
  ): Error {
    const redact = (text: string): string => this.redactSecrets(text, secrets);
    if (err instanceof WorkerUnavailableException) {
      const status = err.httpStatus;
      if (status === 400) {
        return new BadRequestException({
          code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_INVALID,
          message: `worker 拒绝该命令模板或参数：${redact(err.message)}`,
        });
      }
      if (status === 409) {
        return new ConflictException({
          code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_CONFLICT,
          message: `worker 幂等冲突（不同归属复用同一 requestId）：${redact(err.message)}`,
        });
      }
      return new ServiceUnavailableException({
        code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_UNAVAILABLE,
        message:
          `worker 执行敏感命令失败（HTTP ${status ?? 'n/a'}，` +
          `${secretCommandLayerTag(SECRET_COMMAND_TIMEOUT_LAYER.WORKER_REQUEST)}，` +
          `请求超时=命令超时+裕量=${commandTimeoutMs + SECRET_COMMAND_REQUEST_SLACK_MS}ms）`,
      });
    }
    const detail = redact(err instanceof Error ? err.message : String(err));
    return new ServiceUnavailableException({
      code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_UNAVAILABLE,
      message: `worker 执行敏感命令失败：${detail}（${secretCommandLayerTag(
        SECRET_COMMAND_TIMEOUT_LAYER.WORKER_REQUEST,
      )}）`,
    });
  }

  /** 精确值替换脱敏（短值优先按长度倒序，避免子串互相吞掉）。 */
  private redactSecrets(
    text: string,
    secrets: Record<string, string> | null | undefined,
  ): string {
    const values = Object.values(secrets ?? {})
      .filter((value) => typeof value === 'string' && value.length > 0)
      .sort((a, b) => b.length - a.length);
    let out = text;
    for (const value of values) {
      out = out.split(value).join('***');
    }
    return out;
  }

  /**
   * 组装模型可见 envelope：先按明文值精确脱敏，再按 32KB 逐字节截断（worker
   * 已截断过一次，此处为兜底）。不写入渲染命令/argv/cwd/secret/worker 错误原文。
   */
  private secretEnvelope(input: {
    status: SecretCommandEnvelope['status'];
    command: string;
    variables: SecretCommandVariableMeta[];
    provided: boolean;
    secrets: Record<string, string> | null;
    result?: SecretCommandResult;
    timeoutLayer?: SecretCommandTimeoutLayer | null;
  }): SecretCommandEnvelope {
    const scrub = (text: string): [string, boolean] => {
      const redacted = this.redactSecrets(text, input.secrets);
      const bytes = Buffer.from(redacted, 'utf8');
      if (bytes.length <= SECRET_COMMAND_MAX_STREAM_BYTES) {
        return [redacted, false];
      }
      return [
        bytes.subarray(0, SECRET_COMMAND_MAX_STREAM_BYTES).toString('utf8'),
        true,
      ];
    };
    const [stdout, stdoutCut] = scrub(input.result?.stdout ?? '');
    const [stderr, stderrCut] = scrub(input.result?.stderr ?? '');
    // 没有 worker 回包 = 命令没下发过 = 服务端确定未执行（问题 3 的判定口径）。
    const executed = input.result !== undefined;
    return {
      command: input.command,
      variables: input.variables.map((v) => ({
        ...v,
        provided: input.provided,
      })),
      status: input.status,
      disposition: executed
        ? SECRET_COMMAND_DISPOSITION.EXECUTED
        : SECRET_COMMAND_DISPOSITION.NOT_EXECUTED,
      timeoutLayer: input.timeoutLayer ?? null,
      exitCode: input.result?.exitCode ?? null,
      signal: null,
      timedOut: input.result?.status === 'timeout',
      durationMs: input.result?.durationMs ?? 0,
      stdout,
      stderr,
      stdoutTruncated: stdoutCut || input.result?.stdoutTruncated === true,
      stderrTruncated: stderrCut || input.result?.stderrTruncated === true,
    };
  }

  /**
   * wecom_reply：回复企业微信用户（仅当消息来自企微时使用）。
   * - 解析当前团队（teamId/selfInstanceId 可选，未传则从 worker 会话自动解析）→ 校验归属
   * - 查找团队绑定的 wecom_aibot 渠道 → 通过 WecomAibotAdapter 发送到企微（@发送者，群聊时@）
   * - 同时镜像到团队群聊（@发送者 前缀），确保两端可见
   * - 成功/失败均返回 isError:false 的 content 文本，不中断 agent 会话
   */
  async wecomReply(
    ctx: PlatformMcpContext,
    args: {
      teamId?: string;
      taskId?: string;
      selfInstanceId?: string;
      msgtype?: string;
      text?: string;
      atUser?: boolean;
      replyToUser?: string;
      card?: unknown;
      media?: string;
      mediaId?: string;
      filename?: string;
      articles?: Array<{
        title: string;
        description?: string;
        url?: string;
        picurl?: string;
      }>;
      mpnews?: unknown;
    },
  ): Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
    messageId?: string;
    channelId?: string | null;
    wecomSent?: boolean;
  }> {
    const msgtypeRaw = (args.msgtype ?? 'text').trim().toLowerCase();
    const msgtype = [
      'text',
      'markdown',
      'template_card',
      'image',
      'file',
      'mpnews',
    ].includes(msgtypeRaw)
      ? msgtypeRaw
      : 'text';
    const rawText = args.text?.trim() ?? '';
    const atUser = args.atUser ?? true;
    if ((msgtype === 'text' || msgtype === 'markdown') && !rawText) {
      return {
        content: [{ type: 'text', text: '发送失败: text 不能为空' }],
        isError: true,
      };
    }
    if (rawText.length > 4000) {
      return {
        content: [{ type: 'text', text: '发送失败: text 长度超过 4000 字符' }],
        isError: true,
      };
    }
    if (msgtype === 'template_card' && !args.card) {
      return {
        content: [
          { type: 'text', text: '发送失败: template_card 需要 card 参数' },
        ],
        isError: true,
      };
    }
    if (
      (msgtype === 'image' || msgtype === 'file') &&
      !args.media &&
      !args.mediaId
    ) {
      return {
        content: [
          {
            type: 'text',
            text: `发送失败: ${msgtype} 需要 media(文件路径) 或 mediaId 参数`,
          },
        ],
        isError: true,
      };
    }
    if (msgtype === 'mpnews') {
      const rawArticles =
        (args.articles as unknown) ?? (args.mpnews as unknown);
      let articles: Array<{
        title: string;
        description?: string;
        url?: string;
        picurl?: string;
      }> = [];
      if (Array.isArray(rawArticles)) {
        articles = rawArticles as any;
      } else if (
        rawArticles &&
        typeof rawArticles === 'object' &&
        Array.isArray((rawArticles as any).articles)
      ) {
        articles = (rawArticles as any).articles as any;
      } else if (typeof rawArticles === 'string') {
        try {
          const parsed = JSON.parse((rawArticles as string).trim());
          if (Array.isArray(parsed)) articles = parsed as any;
          else if (parsed && Array.isArray(parsed.articles))
            articles = parsed.articles as any;
        } catch {}
      }
      if (!articles || articles.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: '发送失败: mpnews 需要 articles(≥1 篇) 或 mpnews 参数',
            },
          ],
          isError: true,
        };
      }
    }

    let teamId: string | null = args.teamId?.trim() || null;
    let legacyTaskId: string | null = args.taskId?.trim() || null;
    let selfInstanceId: string | null = args.selfInstanceId?.trim() || null;
    try {
      const sess = await (this.prisma as any).session.findFirst({
        where: teamId
          ? { workerId: ctx.workerId, teamId }
          : { workerId: ctx.workerId },
        orderBy: { createdAt: 'desc' },
        select: {
          taskId: true,
          teamId: true,
          teamMemberId: true,
          agentId: true,
        },
      });
      if (sess) {
        if (!teamId) teamId = sess.teamId ?? null;
        if (!legacyTaskId) legacyTaskId = sess.taskId ?? null;
        if (!selfInstanceId) {
          selfInstanceId = sess.teamMemberId ?? sess.agentId ?? null;
        }
      }
    } catch {}
    if (!teamId && legacyTaskId) {
      try {
        const task = await this.prisma.task.findUnique({
          where: { id: legacyTaskId },
          select: { teamId: true },
        });
        teamId = task?.teamId ?? null;
      } catch {}
    }
    if (!teamId) {
      return {
        content: [
          {
            type: 'text',
            text: '发送失败: 无法解析团队上下文（请传 teamId）',
          },
        ],
        isError: true,
      };
    }
    let instanceId: string;
    try {
      const auth = await this.assertWorkerTeam(
        ctx,
        teamId,
        selfInstanceId ?? undefined,
      );
      instanceId = auth.memberId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `发送失败: ${msg}` }],
        isError: true,
      };
    }
    const replyScopeId = teamId;

    /**
     * 当前执行者的成员 id（席位 → 成员）：成员级渠道绑定与成员 DM 的入站消息
     * 定位都要用。放在渠道解析之前，供后续两处复用。
     */
    let callerMemberId: string | null = null;
    try {
      const callerSeat = await (this.prisma as any).teamMember.findUnique({
        where: { id: instanceId },
        select: { memberId: true },
      });
      callerMemberId = callerSeat?.memberId ?? null;
    } catch {}

    const boundWecomChannelIds: string[] = [];
    try {
      const bindings = await (this.prisma as any).teamMessageChannel.findMany({
        where: { teamId },
        select: { messageChannelId: true },
      });
      for (const b of bindings as Array<{ messageChannelId: string }>) {
        try {
          const ch = await (this.prisma as any).messageChannel.findUnique({
            where: { id: b.messageChannelId },
            select: { id: true, type: true },
          });
          if (ch && ch.type === 'wecom_aibot') boundWecomChannelIds.push(ch.id);
        } catch {}
      }
    } catch {}
    /**
     * **成员级渠道绑定**（2026-11-13）：入站渠道可以绑定到成员而不是团队，
     * 消息直达成员私聊（见 message-inbound.service.ts 的定向分支）。
     * 回复路径必须同样认这些渠道，否则会出现「消息进得来、回不出去」——
     * 线上实测：成员收到企微消息后 wecom_reply 报「当前团队未绑定企业微信渠道」。
     */
    try {
      if (callerMemberId) {
        const memberBindings = await (
          this.prisma as any
        ).memberMessageChannel.findMany({
          where: { memberId: callerMemberId },
          select: { messageChannelId: true },
        });
        for (const b of memberBindings as Array<{ messageChannelId: string }>) {
          if (boundWecomChannelIds.includes(b.messageChannelId)) continue;
          try {
            const ch = await (this.prisma as any).messageChannel.findUnique({
              where: { id: b.messageChannelId },
              select: { id: true, type: true },
            });
            if (ch && ch.type === 'wecom_aibot') {
              boundWecomChannelIds.push(ch.id);
            }
          } catch {}
        }
      }
    } catch {}
    if (boundWecomChannelIds.length === 0) {
      // 区分「显式指定团队确实未绑定」与「团队上下文是回填推断出来的」——后者在多团队
      // worker 上可能根本不是当前会话的团队（线上事故 2026-10-13：值班群调用被推断成
      // 无企微绑定的另一团队，报「当前团队未绑定」把模型引向错误方向）。回填场景给出
      // 明确指引：显式传 teamId/selfInstanceId 后重试。
      const viaFallback = ctx.resolvedContext?.fromFallback === true;
      const text = viaFallback
        ? `发送失败: 无法可靠解析团队上下文——回填推断为 ${teamId}（可能非当前会话所属团队），该团队未绑定企业微信渠道。请显式传 teamId 与 selfInstanceId 后重试。`
        : '发送失败: 当前团队与成员均未绑定企业微信渠道（可在「集成」或成员编辑里绑定）';
      return {
        content: [{ type: 'text', text }],
        isError: true,
      };
    }
    let wecomChannelId: string | null = boundWecomChannelIds[0] ?? null;

    let adapter: any | undefined;
    try {
      const WecomAibotAdapterRef = (
        await import('../message-channels/adapters/wecom-aibot.adapter')
      ).WecomAibotAdapter;
      adapter = this.moduleRef?.get(WecomAibotAdapterRef, {
        strict: false,
      }) as unknown;
    } catch {}
    if (!adapter) {
      try {
        const g = globalThis as unknown as Record<string, unknown>;
        adapter = (g as any)['__wecomAdapter'] as unknown;
      } catch {}
    }
    if (!adapter || typeof adapter.sendNewMessage !== 'function') {
      return {
        content: [{ type: 'text', text: '发送失败: WeCom 适配器未就绪' }],
        isError: true,
      };
    }

    const replyToUser = args.replyToUser?.trim() || null;
    let fromName: string | null = null;
    let chattype: string | null = null;
    let activeExternal:
      | (WecomExternalMessage & {
          readonly stream: WecomStreamInfo;
        })
      | null = null;
    let pending: any = null;
    try {
      pending = legacyTaskId
        ? (adapter as any).getPendingOperatorForTask?.(legacyTaskId)
        : null;
      // 显式指定回复对象时：pending 操作者若与目标不符，让位给按用户精确定位。
      if (
        replyToUser &&
        pending &&
        pending.fromUserName !== replyToUser &&
        pending.fromUserId !== replyToUser
      ) {
        pending = null;
      }
      // 入站消息可能落在**成员私聊**（渠道绑成员）而不是团队群聊 —— 先查成员 DM，
      // 否则带 replyToUser 的精确回复会因为「群聊里找不到这条消息」而中止。
      const dmExternal = callerMemberId
        ? await this.findActiveMemberDmExternalMessage(
            callerMemberId,
            adapter,
            replyToUser,
          )
        : null;
      activeExternal = pending
        ? null
        : (dmExternal ??
          (await this.findActiveTeamExternalMessage(
            teamId,
            adapter,
            replyToUser,
          )));
      if (pending) {
        fromName = pending.fromUserName ?? pending.fromUserId ?? null;
        chattype = pending.chattype ?? null;
      } else if (activeExternal) {
        fromName =
          activeExternal.stream.fromUserName ??
          activeExternal.stream.fromUserId ??
          null;
        chattype = activeExternal.stream.chattype ?? null;
      }
      // 显式指定回复对象却未匹配到活跃流（流过期/进程重启）：群聊镜像仍以指定名 @，
      // 避免漏 @。目标可定位性由下方 chatid 锚点守卫先行证明——定位不到就直接中止，
      // 压根走不到发送，所以这里的 fromName 是已验证收件人的名字，而非捏造的成功。
      if (replyToUser && !fromName) {
        fromName = replyToUser;
      }
    } catch {}

    // 出站目标会话：优先入站消息自己的 chatid（多群共用 bot 时唯一可靠来源）；
    // 缺省（pending 路径/旧流未存 chatid）才由适配器回退渠道级 lastChatid。
    let inboundChatId =
      pending?.chatid ?? activeExternal?.stream?.chatid ?? null;
    if (!inboundChatId) {
      // 内存流（10 分钟 TTL）已失效/重启丢失：回退持久化的 chatid 锚点。
      // 成员私聊场景先按成员 DM 频道找（消息在那儿），再回退团队群聊。
      if (callerMemberId) {
        const dmChatId = await this.latestMemberDmExternalChatId(
          callerMemberId,
          replyToUser,
        );
        if (dmChatId) inboundChatId = dmChatId;
      }
      if (!inboundChatId) {
        inboundChatId = await this.latestExternalChatId(teamId, replyToUser);
      }
    }

    // 被动回复（finishStream / replyMedia / replyTemplateCard）带入站帧上下文，天然按消息
    // 定位到人；只有主动推送依赖 chatid。file 无被动通道，永远走主动推送。
    const passiveCapable =
      msgtype === 'text' ||
      msgtype === 'markdown' ||
      msgtype === 'image' ||
      msgtype === 'template_card' ||
      msgtype === 'mpnews';
    const targetResolvable =
      !!inboundChatId || (passiveCapable && !!activeExternal);
    // 2026-10-16 私聊误投事故：指定了回复对象却定位不到其会话时，旧逻辑照样推送，
    // 适配器回退渠道级 lastChatid（= 最后一个发言的人），文件被投给了另一个人，却
    // 因 fromName 被捏造成 replyToUser 而回报 wecomSent:true。此处在任何上传/发送/群
    // 镜像之前硬中止，宁可失败也不误投。
    if (replyToUser && !targetResolvable) {
      return {
        content: [
          {
            type: 'text',
            text: `发送失败: 指定回复对象 ${replyToUser}，但未能定位其企微会话（无活跃入站流，且该用户在锚点窗口内没有可用记录）。为避免误投给其他用户，本次已中止发送。请让该用户先发一条消息后重试，或改用 vteam_group_post 在群内回复。`,
          },
        ],
        isError: true,
      };
    }

    // 主动推送的会话地址：显式指定了回复对象时，地址必须来自该用户的入站锚点，
    // 解析不到即中止——绝不回退渠道级 lastChatid（那是最后一个发言的人，多用户并发
    // 时会把消息投给另一个人，见 2026-10-16 私聊误投事故）。未指定回复对象时保持旧行为。
    const pushAddress = (): string | undefined => {
      if (inboundChatId) return inboundChatId;
      if (!replyToUser) return undefined;
      throw new Error(
        `指定回复对象 ${replyToUser} 后未能定位其企微会话，已中止主动推送以免误投给其他用户。`,
      );
    };

    // 回复须回到用户当初发言的那个机器人：同一 team 绑定多个 wecom 渠道时，
    // 取第一个绑定会把回信发到用户没发言的群里。仅当入站渠道不可考时才回退首个绑定。
    const inboundChannelId =
      pending?.channelId ?? activeExternal?.stream?.channelId ?? null;
    if (inboundChannelId && boundWecomChannelIds.includes(inboundChannelId)) {
      this.logger.log(
        `wecom_reply route to inbound channel teamId=${teamId} channel=${inboundChannelId} bound=${boundWecomChannelIds.length}`,
      );
      wecomChannelId = inboundChannelId;
    }

    let wecomText = rawText;
    let mirrorText = rawText;
    if (fromName && atUser) {
      if (chattype === 'group') {
        wecomText = `@${fromName} ${rawText}`;
      }
      mirrorText = `@${fromName} ${rawText}`;
    } else if (fromName) {
      mirrorText = `@${fromName} ${rawText}`;
    }

    let wecomSent = false;
    let resolvedCard: unknown = args.card ?? null;
    let mirrorContent: any = null;
    // file/image 回复成功后归档得到的附件元数据：镜像到团队群聊时挂载，
    // 与 group_post 的 fileRef 附件同一形状（含 artifactId/taskId 可跳文档站）。
    let mirrorAttachment: GroupPostAttachment | undefined;
    let sendError: string | null = null;
    try {
      if (msgtype === 'text' || msgtype === 'markdown') {
        if (
          activeExternal &&
          typeof (adapter as any).finishStream === 'function'
        ) {
          try {
            wecomSent = await (adapter as any).finishStream(
              activeExternal.id,
              wecomText,
            );
            if (wecomSent) {
              this.logger.log(
                `wecom_reply finishStream ok teamId=${teamId} internalMessageId=${activeExternal.id} stream replaced`,
              );
            } else {
              this.logger.log(
                `wecom_reply finishStream miss teamId=${teamId} internalMessageId=${activeExternal.id} fallback to sendNewMessage`,
              );
            }
          } catch (e) {
            this.logger.warn(
              `wecom_reply finishStream error teamId=${teamId}: ${(e as Error).message}`,
            );
          }
        }
        if (
          !wecomSent &&
          typeof (adapter as any).sendNewMessage === 'function'
        ) {
          wecomSent = await (adapter as any).sendNewMessage(
            wecomChannelId,
            wecomText,
            pushAddress(),
          );
        }
        if (
          !wecomSent &&
          typeof (adapter as any).sendFallbackMessage === 'function'
        ) {
          wecomSent = await (adapter as any).sendFallbackMessage(
            wecomChannelId,
            wecomText,
            pushAddress(),
          );
        }
        mirrorContent = { text: mirrorText, msgtype, parts: [] };
      } else if (msgtype === 'template_card') {
        let cardObj: any;
        try {
          if (typeof resolvedCard === 'string') {
            const s = (resolvedCard as string).trim();
            cardObj = s ? JSON.parse(s) : null;
          } else {
            cardObj = resolvedCard as any;
          }
        } catch (e) {
          sendError = `card JSON 解析失败: ${(e as Error).message}`;
          this.logger.warn(
            `wecom_reply template_card JSON parse failed teamId=${teamId} err=${(e as Error).message} raw=${String(resolvedCard).slice(0, 800)}`,
          );
          throw new Error(sendError);
        }
        if (
          cardObj &&
          typeof cardObj === 'object' &&
          !cardObj.card_type &&
          cardObj.template_card &&
          typeof cardObj.template_card === 'object'
        ) {
          this.logger.log(
            `wecom_reply template_card unwrap template_card wrapper teamId=${teamId}`,
          );
          cardObj = cardObj.template_card;
        }
        if (
          cardObj &&
          typeof cardObj === 'object' &&
          !cardObj.card_type &&
          cardObj.card &&
          typeof cardObj.card === 'object' &&
          cardObj.card.card_type
        ) {
          this.logger.log(
            `wecom_reply template_card unwrap card wrapper teamId=${teamId}`,
          );
          cardObj = cardObj.card;
        }
        if (!cardObj || typeof cardObj !== 'object') {
          sendError = 'card 必须为 JSON 对象';
          throw new Error(sendError);
        }
        const validCardTypes = [
          'text_notice',
          'button_interaction',
          'vote_interaction',
          'news_notice',
          'multiple_interaction',
        ];
        if (!cardObj.card_type || typeof cardObj.card_type !== 'string') {
          sendError =
            'card.card_type 必填（如 text_notice / button_interaction / vote_interaction / news_notice）';
          this.logger.warn(
            `wecom_reply template_card missing card_type teamId=${teamId} card=${JSON.stringify(cardObj).slice(0, 1200)}`,
          );
          throw new Error(sendError);
        }
        if (!validCardTypes.includes(cardObj.card_type)) {
          this.logger.warn(
            `wecom_reply template_card unknown card_type=${cardObj.card_type} teamId=${teamId}`,
          );
        }
        // Only card_type + main_title are required; icon_url/pic_url/image_url/card_image etc are all optional (no image required to send card)
        if (!cardObj.main_title || typeof cardObj.main_title !== 'object') {
          // Graceful: if main_title missing but we have rawText fallback, inject minimal main_title; else require it
          if (rawText) {
            cardObj.main_title = {
              title: rawText.slice(0, 64),
              desc: rawText.slice(0, 512),
            };
            this.logger.log(
              `wecom_reply template_card auto-filled main_title from text teamId=${teamId} card_type=${cardObj.card_type}`,
            );
          } else if (
            [
              'text_notice',
              'news_notice',
              'button_interaction',
              'vote_interaction',
              'multiple_interaction',
            ].includes(cardObj.card_type)
          ) {
            sendError =
              'card.main_title 必填（card_type 已提供但 main_title 缺失，image/pic_url 等均为可选）';
            this.logger.warn(
              `wecom_reply template_card missing main_title teamId=${teamId} card_type=${cardObj.card_type} card=${JSON.stringify(cardObj).slice(0, 800)}`,
            );
            throw new Error(sendError);
          }
        }
        // Auto-fill task_id (WeCom requires unique per vote; same value reused causes 42014 taskid has existed)
        // Generate unique per card send: base_sanitized + _<timestamp>_<random>, keep <64 and [\w\-@] charset
        const genUniqueTaskId = (base: string): string => {
          const sanitized =
            base.replace(/[^a-zA-Z0-9_\-@]/g, '_') || 't_default';
          const suffix = `_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const maxBase = 64 - suffix.length;
          return `${sanitized.slice(0, Math.max(1, maxBase))}${suffix}`.slice(
            0,
            64,
          );
        };
        if (!cardObj.task_id) {
          cardObj.task_id = genUniqueTaskId(replyScopeId);
        } else {
          // Provided task_id must also be unique per send; sanitize and ensure uniqueness to avoid 42014
          const provided = String(cardObj.task_id).trim();
          const sanitizedProvided =
            provided.replace(/[^a-zA-Z0-9_\-@]/g, '_').slice(0, 64) ||
            genUniqueTaskId(replyScopeId);
          // If provided equals base sanitized (reused t_0000000014), make it unique
          const baseSanitized = replyScopeId.replace(/[^a-zA-Z0-9_\-@]/g, '_');
          if (
            sanitizedProvided === baseSanitized ||
            sanitizedProvided === replyScopeId
          ) {
            cardObj.task_id = genUniqueTaskId(replyScopeId);
          } else {
            // Ensure length <64 and unique suffix to avoid collision when same LLM value reused
            const suffix = `_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const needsSuffix = cardObj.task_id === sanitizedProvided; // reused literal
            // Append short suffix if provided looks like repeated reuse (defensive); keep total <64
            if (needsSuffix && sanitizedProvided.length <= 48) {
              cardObj.task_id = `${sanitizedProvided}${suffix}`.slice(0, 64);
            } else {
              cardObj.task_id = sanitizedProvided.slice(0, 64);
              // If still collision risk and provided not unique enough, ensure randomness for vote_interaction
              if (
                cardObj.card_type === 'vote_interaction' &&
                sanitizedProvided.length < 60
              ) {
                cardObj.task_id =
                  `${sanitizedProvided.slice(0, 64 - suffix.length)}${suffix}`.slice(
                    0,
                    64,
                  );
              }
            }
          }
        }
        // Per-type normalization per WeCom spec:
        // - text_notice / news_notice: card_action REQUIRED, type MUST be 1 or 2 (42045 if type 0 / missing). Auto-fill type=1 with placeholder URL.
        // - button_interaction / vote_interaction / multiple_interaction: card_action OPTIONAL; do NOT auto-add type 0 (working question cards have none). Only validate if present.
        // - button_list type=1 without url -> 42028 Missing Url; auto-fill placeholder URL.
        const PLACEHOLDER_URL = 'https://work.weixin.qq.com';
        const noticeTypes = new Set(['text_notice', 'news_notice']);
        const interactiveTypes = new Set([
          'button_interaction',
          'vote_interaction',
          'multiple_interaction',
        ]);
        if ('card_style' in cardObj) {
          delete cardObj.card_style;
          this.logger.log(
            `wecom_reply template_card stripped invalid card_style teamId=${teamId}`,
          );
        }
        if (!cardObj.source || typeof cardObj.source !== 'object') {
          cardObj.source = { desc: 'vteam', desc_color: 0 };
          this.logger.log(
            `wecom_reply template_card auto-filled source teamId=${teamId} card_type=${cardObj.card_type}`,
          );
        } else {
          const sc: any = cardObj.source;
          if (
            typeof sc.desc_color !== 'undefined' &&
            ![0, 1, 2, 3].includes(sc.desc_color)
          ) {
            sc.desc_color = 0;
          }
        }
        // Per-type card_action handling
        if (noticeTypes.has(cardObj.card_type)) {
          const ca: any = cardObj.card_action;
          const hasValidType1 =
            ca &&
            typeof ca === 'object' &&
            ca.type === 1 &&
            typeof ca.url === 'string' &&
            ca.url.trim();
          const hasValidType2 =
            ca &&
            typeof ca === 'object' &&
            ca.type === 2 &&
            typeof ca.appid === 'string' &&
            ca.appid.trim();
          if (!hasValidType1 && !hasValidType2) {
            // Fix 42045: type 0 or missing is invalid for text_notice/news_notice; must be 1 or 2
            if (ca && typeof ca === 'object' && ca.type === 2 && !ca.appid) {
              // Attempts type 2 but missing appid -> fallback to type 1
            }
            cardObj.card_action = { type: 1, url: PLACEHOLDER_URL };
            this.logger.log(
              `wecom_reply template_card auto-filled card_action type=1 url=${PLACEHOLDER_URL} for ${cardObj.card_type} teamId=${teamId} (42045 fix)`,
            );
          } else {
            // Valid type exists but ensure required field present
            if (ca.type === 1 && (!ca.url || !String(ca.url).trim())) {
              ca.url = PLACEHOLDER_URL;
              this.logger.log(
                `wecom_reply template_card patched card_action url placeholder teamId=${teamId}`,
              );
            }
          }
        } else if (interactiveTypes.has(cardObj.card_type)) {
          // For interactive, card_action optional; remove invalid ones instead of adding type 0
          if (cardObj.card_action && typeof cardObj.card_action === 'object') {
            const ca: any = cardObj.card_action;
            if (![0, 1, 2].includes(ca.type)) {
              delete cardObj.card_action;
              this.logger.log(
                `wecom_reply template_card stripped invalid card_action type=${ca.type} for interactive ${cardObj.card_type} teamId=${teamId}`,
              );
            } else if (ca.type === 1 && (!ca.url || !String(ca.url).trim())) {
              // Instead of downgrading to type 0, auto-fill url to avoid 42028-like handling? For card_action fallback to delete
              // Prefer delete to avoid accidental 42045; but type 1 without url would be invalid anywhere, so patch
              ca.url = PLACEHOLDER_URL;
              this.logger.log(
                `wecom_reply template_card patched interactive card_action url placeholder teamId=${teamId}`,
              );
            } else if (
              ca.type === 2 &&
              (!ca.appid || !String(ca.appid).trim())
            ) {
              delete cardObj.card_action;
              this.logger.log(
                `wecom_reply template_card stripped invalid card_action appid missing for interactive ${cardObj.card_type} teamId=${teamId}`,
              );
            }
          }
          // Do NOT auto-add card_action if missing — working button_interaction cards have none
        } else {
          // Unknown type: keep generic fallback but ensure not 42045; prefer delete invalid
          if (
            !cardObj.card_action ||
            typeof cardObj.card_action !== 'object' ||
            typeof (cardObj.card_action as any).type === 'undefined'
          ) {
            // Leave absent rather than forcing type 0 which may be invalid for notice-like unknown
          } else {
            const ca: any = cardObj.card_action;
            if (![0, 1, 2].includes(ca.type)) delete cardObj.card_action;
            else if (ca.type === 1 && !ca.url) ca.url = PLACEHOLDER_URL;
            else if (ca.type === 2 && !ca.appid) delete cardObj.card_action;
          }
        }
        // button_list per-item fix: type 1 without url -> 42028 Missing Url
        if (Array.isArray(cardObj.button_list)) {
          let patched = 0;
          for (let i = 0; i < cardObj.button_list.length; i++) {
            const btn: any = cardObj.button_list[i];
            if (!btn || typeof btn !== 'object') continue;
            // Ensure key exists (required for callback routing)
            if (!btn.key || typeof btn.key !== 'string' || !btn.key.trim()) {
              btn.key = `btn_${i}_${Date.now()}`.slice(0, 1024);
              patched++;
            }
            // Ensure style valid (1-4)
            if (
              typeof btn.style !== 'undefined' &&
              ![1, 2, 3, 4].includes(btn.style)
            ) {
              btn.style = 1;
              patched++;
            }
            // Fix 42028: type 1 requires url
            if (btn.type === 1 && (!btn.url || !String(btn.url).trim())) {
              btn.url = PLACEHOLDER_URL;
              patched++;
              this.logger.log(
                `wecom_reply template_card patched button_list[${i}] missing url -> placeholder teamId=${teamId}`,
              );
            }
            // If type is present but not 0/1/2, normalize to absent (key-based button)
            if (
              typeof btn.type !== 'undefined' &&
              ![0, 1, 2].includes(btn.type)
            ) {
              delete btn.type;
              if (btn.url) delete btn.url;
              if (btn.appid) delete btn.appid;
              patched++;
            }
            // If button has type but also missing required field for non-key semantics, fallback to key-based
            if (btn.type === 2 && (!btn.appid || !String(btn.appid).trim())) {
              delete btn.type;
              delete btn.appid;
              if (btn.pagepath) delete btn.pagepath;
              patched++;
            }
            // For pure key-based interactive buttons (SDK spec), strip url/type if url was dummy but type inconsistent
            // Keep type/url only when explicitly intended; otherwise ensure key-based button passes validation
            // If button has no type, ensure no stray url causes confusion (strip if not type 1)
            if (typeof btn.type === 'undefined' && btn.url && !btn.key) {
              // Keep url only if type 1 was intended; since type missing, url is stray — keep but log
            }
          }
          if (patched)
            this.logger.log(
              `wecom_reply template_card patched ${patched} button_list items teamId=${teamId} card_type=${cardObj.card_type}`,
            );
        }
        // jump_list and horizontal_content_list similar per-item url fixes (type 1 needs url, type 2 needs appid)
        for (const listKey of [
          'jump_list',
          'horizontal_content_list',
        ] as const) {
          if (Array.isArray((cardObj as any)[listKey])) {
            for (const item of (cardObj as any)[listKey] as any[]) {
              if (!item || typeof item !== 'object') continue;
              if (item.type === 1 && (!item.url || !String(item.url).trim())) {
                item.url = PLACEHOLDER_URL;
                this.logger.log(
                  `wecom_reply template_card patched ${listKey} type1 missing url -> placeholder teamId=${teamId}`,
                );
              }
              if (
                item.type === 2 &&
                (!item.appid || !String(item.appid).trim())
              ) {
                // fallback to url jump
                item.type = 1;
                item.url = PLACEHOLDER_URL;
                delete item.appid;
                this.logger.log(
                  `wecom_reply template_card patched ${listKey} type2 missing appid -> fallback type1 teamId=${teamId}`,
                );
              }
            }
          }
        }
        // quote_area type 1 needs url
        if (cardObj.quote_area && typeof cardObj.quote_area === 'object') {
          const qa: any = cardObj.quote_area;
          if (qa.type === 1 && (!qa.url || !String(qa.url).trim())) {
            qa.url = PLACEHOLDER_URL;
            this.logger.log(
              `wecom_reply template_card patched quote_area missing url teamId=${teamId}`,
            );
          }
          if (qa.type === 2 && (!qa.appid || !String(qa.appid).trim())) {
            qa.type = 0;
            delete qa.appid;
            this.logger.log(
              `wecom_reply template_card patched quote_area type2 missing appid -> type0 teamId=${teamId}`,
            );
          }
        }
        if (cardObj.card_type === 'news_notice') {
          const ci: any = cardObj.card_image;
          if (
            !ci ||
            typeof ci !== 'object' ||
            !ci.url ||
            !String(ci.url).trim()
          ) {
            cardObj.card_image = { url: PLACEHOLDER_URL };
            this.logger.log(
              `wecom_reply template_card auto-filled card_image placeholder for news_notice teamId=${teamId} (42044 fix)`,
            );
          } else if (
            typeof ci.url === 'string' &&
            !/^https?:\/\//.test(ci.url.trim())
          ) {
            ci.url = PLACEHOLDER_URL;
            this.logger.log(
              `wecom_reply template_card patched card_image url placeholder for news_notice teamId=${teamId}`,
            );
          }
          if (
            !cardObj.image_text_area ||
            typeof cardObj.image_text_area !== 'object'
          ) {
            const t =
              (cardObj.main_title as any)?.title ??
              rawText?.slice(0, 64) ??
              '图文消息';
            const d =
              (cardObj.main_title as any)?.desc ?? rawText?.slice(0, 512) ?? '';
            cardObj.image_text_area = {
              type: 1,
              title: String(t).slice(0, 64),
              desc: String(d).slice(0, 512),
              url: PLACEHOLDER_URL,
              image_url: PLACEHOLDER_URL,
            };
            this.logger.log(
              `wecom_reply template_card auto-filled image_text_area for news_notice teamId=${teamId}`,
            );
          }
        }
        if (cardObj.card_type === 'vote_interaction') {
          const cb: any = cardObj.checkbox;
          let optionList: any[] | null = null;
          if (
            cb &&
            typeof cb === 'object' &&
            Array.isArray(cb.option_list) &&
            cb.option_list.length > 0
          ) {
            optionList = cb.option_list;
          }
          if (!optionList || optionList.length === 0) {
            const rawList: any =
              (cardObj as any).vote_list ??
              (cardObj as any).option_list ??
              (cardObj as any).options ??
              (cardObj as any).select_list?.option_list ??
              (cardObj as any).select_list;
            if (Array.isArray(rawList) && rawList.length > 0)
              optionList = rawList;
            else if (
              rawList &&
              typeof rawList === 'object' &&
              Array.isArray((rawList as any).option_list)
            )
              optionList = (rawList as any).option_list;
          }
          if (optionList && optionList.length > 0) {
            const seen = new Set<string>();
            const questionKeyRaw =
              cb?.question_key ??
              (cardObj as any).vote_title ??
              (cardObj as any).question_key ??
              cardObj.main_title?.title ??
              String(replyScopeId).slice(0, 32);
            const questionKey =
              String(questionKeyRaw).slice(0, 1024) ||
              String(replyScopeId).slice(0, 1024);
            const titleRaw =
              (cardObj as any).vote_title ??
              cb?.title ??
              cardObj.main_title?.title ??
              '';
            const mapped = optionList
              .slice(0, 20)
              .map((o: any, idx: number) => {
                if (typeof o === 'string') {
                  const text = o.trim().slice(0, 17) || `选项${idx + 1}`;
                  let id = `${questionKey}:${text}`.slice(0, 128);
                  if (seen.has(id)) id = `${id}_${idx}`.slice(0, 128);
                  seen.add(id);
                  return { id, text };
                }
                const textRaw =
                  o.text ?? o.label ?? o.title ?? o.name ?? String(o.id ?? '');
                const text =
                  String(textRaw).trim().slice(0, 17) || `选项${idx + 1}`;
                let id =
                  String(o.id ?? o.key ?? `${questionKey}:${text}`).slice(
                    0,
                    128,
                  ) || `${questionKey}:${text}`.slice(0, 128);
                if (seen.has(id)) id = `${id}_${idx}`.slice(0, 128);
                seen.add(id);
                const item: any = { id, text };
                if (typeof o.is_checked === 'boolean')
                  item.is_checked = o.is_checked;
                return item;
              });
            while (mapped.length < 2) {
              const idx = mapped.length;
              const text = `选项${idx + 1}`;
              const id = `${questionKey}:${text}_${idx}`.slice(0, 128);
              if (!seen.has(id)) {
                seen.add(id);
                mapped.push({ id, text });
              } else mapped.push({ id: `${id}x`, text });
            }
            cardObj.checkbox = {
              question_key: questionKey,
              title: String(titleRaw).slice(0, 64) || undefined,
              option_list: mapped,
              mode: typeof cb?.mode === 'number' ? cb.mode : 0,
              disable: typeof cb?.disable === 'boolean' ? cb.disable : false,
            };
            if (!cardObj.checkbox.title) delete cardObj.checkbox.title;
            if (
              typeof cardObj.checkbox.disable === 'undefined' ||
              cardObj.checkbox.disable === false
            )
              delete cardObj.checkbox.disable;
            if ('vote_list' in cardObj) delete (cardObj as any).vote_list;
            if ('vote_title' in cardObj) delete (cardObj as any).vote_title;
            if (
              'select_list' in cardObj &&
              (cardObj as any).select_list?.option_list
            )
              delete (cardObj as any).select_list;
            if (
              !cardObj.submit_button ||
              typeof cardObj.submit_button !== 'object'
            ) {
              cardObj.submit_button = {
                text: '提交',
                key: `${questionKey}:submit`.slice(0, 1024),
              };
            } else {
              if (!(cardObj.submit_button as any).key)
                (cardObj.submit_button as any).key =
                  `${questionKey}:submit`.slice(0, 1024);
              if (!(cardObj.submit_button as any).text)
                (cardObj.submit_button as any).text = '提交';
            }
            this.logger.log(
              `wecom_reply template_card normalized vote_interaction teamId=${teamId} question_key=${questionKey} options=${mapped.length} (42037 fix)`,
            );
          } else if (
            !cb ||
            !Array.isArray(cb.option_list) ||
            cb.option_list.length < 2
          ) {
            const questionKey = String(
              (cardObj as any).vote_title ??
                cardObj.main_title?.title ??
                String(replyScopeId).slice(0, 32),
            ).slice(0, 1024);
            const mapped = [
              { id: `${questionKey}:选项1`.slice(0, 128), text: '选项1' },
              { id: `${questionKey}:选项2`.slice(0, 128), text: '选项2' },
            ];
            cardObj.checkbox = {
              question_key: questionKey,
              option_list: mapped,
              mode: 0,
            };
            cardObj.submit_button = {
              text: '提交',
              key: `${questionKey}:submit`.slice(0, 1024),
            };
            if ('vote_list' in cardObj) delete (cardObj as any).vote_list;
            if ('vote_title' in cardObj) delete (cardObj as any).vote_title;
            this.logger.log(
              `wecom_reply template_card fabricated vote_interaction options teamId=${teamId} (42037 fix)`,
            );
          }
        }
        // Ensure at least one content field exists for empty interactive cards; sub_title_text is optional but helps rendering
        if (
          !cardObj.sub_title_text &&
          !cardObj.quote_area &&
          !cardObj.horizontal_content_list &&
          !cardObj.jump_list &&
          !cardObj.button_list &&
          !cardObj.checkbox &&
          !cardObj.select_list &&
          !cardObj.card_image &&
          !cardObj.image_text_area &&
          !cardObj.vertical_content_list
        ) {
          // For pure text_notice with only main_title, fill sub_title_text from main_title.desc or rawText to avoid empty card rejection
          const fallbackDesc =
            (cardObj.main_title as any)?.desc ??
            rawText?.slice(0, 512) ??
            '详情请查看';
          if (fallbackDesc)
            cardObj.sub_title_text = String(fallbackDesc).slice(0, 512);
        }
        // Log normalized card for debugging (slice to avoid oversized)
        this.logger.log(
          `wecom_reply template_card normalized teamId=${teamId} card_type=${cardObj.card_type} task_id=${cardObj.task_id} card=${JSON.stringify(cardObj).slice(0, 2000)}`,
        );
        resolvedCard = cardObj;
        let internalId: string | null = null;
        try {
          const ext = activeExternal;
          if (ext) internalId = ext.id;
        } catch {}
        // Prefer passive reply (carries replyStream context + req_id) for chattype single/group both work via frameHeaders; fallback to active sendMessage
        try {
          if (
            internalId &&
            typeof (adapter as any).replyTemplateCard === 'function'
          ) {
            this.logger.log(
              `wecom_reply trying replyTemplateCard internalId=${internalId} chattype=${chattype ?? 'unknown'} teamId=${teamId}`,
            );
            wecomSent = await (adapter as any).replyTemplateCard(
              internalId,
              cardObj,
            );
            if (!wecomSent)
              this.logger.warn(
                `wecom_reply replyTemplateCard returned false internalId=${internalId} fallback to sendTemplateCard`,
              );
          }
        } catch (e) {
          this.logger.warn(
            `wecom_reply replyTemplateCard threw teamId=${teamId} card=${JSON.stringify(cardObj).slice(0, 800)} err=${(e as Error).message} stack=${(e as Error).stack?.slice(0, 600) ?? ''}`,
          );
        }
        if (
          !wecomSent &&
          typeof (adapter as any).sendTemplateCard === 'function'
        ) {
          // 主动推送卡片必须带上被指定用户的会话地址（旧实现无此参数，只能落到
          // lastChatid）。放在 try 外，让 pushAddress 的中止冒泡到外层 catch，
          // 错误原因才能随 isError 回给模型。
          const targetChatId = pushAddress();
          try {
            this.logger.log(
              `wecom_reply trying sendTemplateCard channel=${wecomChannelId} chatId=${targetChatId ?? 'lastChatid'} teamId=${teamId}`,
            );
            wecomSent = await (adapter as any).sendTemplateCard(
              wecomChannelId,
              cardObj,
              targetChatId,
            );
          } catch (e) {
            this.logger.warn(
              `wecom_reply sendTemplateCard threw teamId=${teamId} card=${JSON.stringify(cardObj).slice(0, 800)} err=${(e as Error).message}`,
            );
          }
        }
        if (!wecomSent) {
          this.logger.warn(
            `wecom_reply template_card both methods failed teamId=${teamId} card_type=${cardObj.card_type} internalId=${internalId ?? 'null'} channel=${wecomChannelId} card=${JSON.stringify(cardObj).slice(0, 2000)}`,
          );
        }
        mirrorContent = {
          text:
            mirrorText ||
            (cardObj?.main_title?.title ??
              cardObj?.main_title?.desc ??
              '[template_card]'),
          msgtype,
          card: cardObj,
          parts: [],
        };
      } else if (msgtype === 'mpnews') {
        let articles: Array<{
          title: string;
          description?: string;
          url?: string;
          picurl?: string;
          digest?: string;
          content?: string;
          thumb_media_id?: string;
          author?: string;
          content_source_url?: string;
        }> = [];
        const raw = (args.articles as unknown) ?? (args.mpnews as unknown);
        if (Array.isArray(raw)) {
          articles = raw as any;
        } else if (
          raw &&
          typeof raw === 'object' &&
          Array.isArray((raw as any).articles)
        ) {
          articles = (raw as any).articles as any;
        } else if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse((raw as string).trim());
            if (Array.isArray(parsed)) articles = parsed as any;
            else if (parsed && Array.isArray(parsed.articles))
              articles = parsed.articles as any;
          } catch {}
        }
        if (!articles || articles.length === 0) {
          sendError = 'mpnews 需要 articles(≥1 篇) 或 mpnews 参数';
          throw new Error(sendError);
        }
        const sanitizedTaskId = (() => {
          const s =
            replyScopeId.replace(/[^a-zA-Z0-9_\-@]/g, '_') || 't_default';
          const suffix = `_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          return `${s.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`.slice(
            0,
            64,
          );
        })();
        const normalized = articles.slice(0, 8).map((a) => {
          const title =
            String(a.title ?? '')
              .trim()
              .slice(0, 64) || '标题';
          const descRaw = (
            a.description ??
            (a as any).digest ??
            a.content ??
            ''
          )
            .toString()
            .trim();
          const desc = descRaw ? descRaw.slice(0, 512) : undefined;
          const url =
            (a.url ?? (a as any).content_source_url ?? '').toString().trim() ||
            undefined;
          const picurl = (a.picurl ?? '').toString().trim() || undefined;
          const item: Record<string, unknown> = { title };
          if (desc) item.desc = desc;
          if (url) item.url = url;
          if (picurl) item.picurl = picurl;
          return item;
        });
        const first = normalized[0] as Record<string, unknown>;
        const cardObj: Record<string, unknown> = {
          card_type: 'news_notice',
          main_title: {
            title: String(first.title ?? '图文消息').slice(0, 64),
            desc:
              (first.desc as string | undefined)?.slice(0, 512) ??
              rawText.slice(0, 512) ??
              String(first.title),
          },
          task_id: sanitizedTaskId,
        };
        if (first.picurl) {
          (cardObj as Record<string, unknown>).card_image = {
            url: first.picurl as string,
          };
        }
        if (normalized.length === 1) {
          const imgTxt: Record<string, unknown> = {
            type: 1,
            title: first.title as string,
          };
          if (first.desc) imgTxt.desc = first.desc as string;
          if (first.url) imgTxt.url = first.url as string;
          if (first.picurl) imgTxt.image_url = first.picurl as string;
          (cardObj as Record<string, unknown>).image_text_area = imgTxt;
        } else {
          const list = normalized.map((a) => {
            const r: Record<string, unknown> = {
              title: a.title as unknown as string,
            };
            if (a.desc) r.desc = a.desc as unknown as string;
            if (a.url) r.url = a.url as unknown as string;
            if (a.picurl) r.image_url = a.picurl as unknown as string;
            return r;
          });
          (cardObj as Record<string, unknown>).news_info = { list };
          if (first.picurl)
            (cardObj as Record<string, unknown>).card_image = {
              url: first.picurl as string,
            };
        }
        if (rawText)
          (cardObj as Record<string, unknown>).quote_area = {
            type: 0,
            title: rawText.slice(0, 512),
          };
        // 42045 fix for news_notice: card_action type must be 1 or 2, add source as well
        if (!(cardObj as any).source)
          (cardObj as any).source = { desc: 'vteam', desc_color: 0 };
        if (!(cardObj as any).card_action)
          (cardObj as any).card_action = {
            type: 1,
            url: 'https://work.weixin.qq.com',
          };
        else {
          const ca: any = (cardObj as any).card_action;
          if (ca.type === 1 && !ca.url) ca.url = 'https://work.weixin.qq.com';
          if (ca.type !== 1 && ca.type !== 2) {
            ca.type = 1;
            ca.url = 'https://work.weixin.qq.com';
          }
        }
        this.logger.log(
          `wecom_reply mpnews normalized teamId=${teamId} articles=${normalized.length} hasPic=${normalized.some((a) => !!a.picurl)} card=${JSON.stringify(cardObj).slice(0, 2000)}`,
        );
        resolvedCard = cardObj;
        let internalId: string | null = null;
        try {
          const ext = activeExternal;
          if (ext) internalId = ext.id;
        } catch {}
        try {
          if (
            internalId &&
            typeof (adapter as any).replyTemplateCard === 'function'
          ) {
            this.logger.log(
              `wecom_reply mpnews trying replyTemplateCard internalId=${internalId} teamId=${teamId}`,
            );
            wecomSent = await (adapter as any).replyTemplateCard(
              internalId,
              cardObj,
            );
            if (!wecomSent)
              this.logger.warn(
                `wecom_reply mpnews replyTemplateCard returned false internalId=${internalId} fallback to sendTemplateCard`,
              );
          }
        } catch (e) {
          this.logger.warn(
            `wecom_reply mpnews replyTemplateCard threw teamId=${teamId} err=${(e as Error).message}`,
          );
        }
        if (
          !wecomSent &&
          typeof (adapter as any).sendTemplateCard === 'function'
        ) {
          // 同 template_card：mpnews 也走主动推送兜底，必须带目标会话地址。
          const targetChatId = pushAddress();
          try {
            this.logger.log(
              `wecom_reply mpnews trying sendTemplateCard channel=${wecomChannelId} chatId=${targetChatId ?? 'lastChatid'} teamId=${teamId}`,
            );
            wecomSent = await (adapter as any).sendTemplateCard(
              wecomChannelId,
              cardObj,
              targetChatId,
            );
          } catch (e) {
            this.logger.warn(
              `wecom_reply mpnews sendTemplateCard threw teamId=${teamId} err=${(e as Error).message}`,
            );
          }
        }
        if (!wecomSent) {
          this.logger.warn(
            `wecom_reply mpnews both methods failed teamId=${teamId} internalId=${internalId ?? 'null'} channel=${wecomChannelId}`,
          );
        }
        mirrorContent = {
          text: mirrorText || (first.title as string) || '[mpnews]',
          msgtype: 'mpnews',
          card: cardObj,
          articles: normalized,
          parts: [],
        };
      } else if (msgtype === 'image' || msgtype === 'file') {
        // image/file 共用媒体链路：buffer 解析 → uploadMediaBuffer → replyMedia
        // （被动）→ sendMediaMessage（主动）回退；仅上传 mediaType 不同。
        const mediaKind: 'image' | 'file' =
          msgtype === 'file' ? 'file' : 'image';
        const defaultName = mediaKind === 'file' ? 'file.bin' : 'image.png';
        let mediaIdToSend: string | null = args.mediaId?.trim() || null;
        let resolvedFilename = (args.filename?.trim() ||
          (args.media
            ? args.media.split(/[\\/]/).pop() || defaultName
            : defaultName)) as string;
        // 归档源：从 media 读到字节时记录，企微发送成功后落盘+归档+挂群聊附件。
        // 仅传 mediaId 时 server 拿不到字节（企微侧 media_id 不可反查内容），无法归档。
        let archiveSource: {
          buffer: Buffer;
          fileRef: string;
          filename: string;
        } | null = null;
        // media=art_xxx 命中已归档产出物时记录来源：用于还原真实文件名，并让
        // 群聊镜像附件直接复用该产出物（带 artifactId/taskId，可跳完整文档站，
        // 不再用 art_ 编号当文件名重新落一份无扩展名文件）。
        let resolvedArtifact: {
          artifactId: string;
          taskId: string;
          title: string | null;
          contentRef: string;
        } | null = null;
        if (!mediaIdToSend) {
          const mediaRef = (args.media ?? '').trim();
          if (!mediaRef) {
            sendError = `${mediaKind} 需要 media(文件路径) 或 mediaId 参数`;
            throw new Error(sendError);
          }
          let buffer: Buffer | null = null;
          // /uploads 直读失败原因：仅「文件不存在」回退 worker；最终失败时与 worker 错误聚合展示。
          let uploadReadError: string | null = null;
          // Try artifactId / archive path first, then /uploads direct, then worker fetch
          try {
            if (legacyTaskId && mediaRef.startsWith('art_')) {
              const artifactId = mediaRef
                .split('@')[0]
                .split('/')[0]
                .split('?')[0];
              const direct = await (
                this.prisma as any
              ).artifactVersion.findFirst({
                where: { artifactId, artifact: { taskId: legacyTaskId } },
                orderBy: { version: 'desc' },
                select: {
                  contentRef: true,
                  artifactId: true,
                  artifact: { select: { taskId: true, title: true } },
                },
              });
              if (direct?.contentRef) {
                buffer = await FileStorageService.readUploadedFile(
                  direct.contentRef,
                );
                resolvedArtifact = {
                  artifactId: String(direct.artifactId ?? artifactId),
                  taskId: String(direct.artifact?.taskId ?? legacyTaskId),
                  title: direct.artifact?.title ?? null,
                  contentRef: direct.contentRef,
                };
              }
            } else if (!legacyTaskId && teamId && mediaRef.startsWith('art_')) {
              // fb_0000000004：团队直聊无 taskId，且 wecom_reply schema 没有
              // taskId 参数（旧 taskId 被刻意剥离），上面的任务维度分支永远打不中
              // →「已归档 artifactId 服务端自动拉取」的承诺在团队直聊落空。
              // 团队维度按 artifactId 直解，归属校验 fail-closed：
              // artifact.taskId → task.teamId 必须等于当前团队，防跨团队拉取越权。
              // 调用方团队归属已由上游 assertWorkerTeam 校验。
              const artifactId = mediaRef
                .split('@')[0]
                .split('/')[0]
                .split('?')[0];
              const teamVersion = await (
                this.prisma as any
              ).artifactVersion.findFirst({
                where: { artifactId },
                orderBy: { version: 'desc' },
                select: { contentRef: true, artifactId: true },
              });
              if (teamVersion?.contentRef) {
                const art = await (this.prisma as any).artifact.findUnique({
                  where: { id: artifactId },
                  select: { taskId: true, title: true },
                });
                const ownerTeamId = art?.taskId
                  ? (
                      await (this.prisma as any).task.findUnique({
                        where: { id: art.taskId },
                        select: { teamId: true },
                      })
                    )?.teamId
                  : null;
                if (ownerTeamId !== teamId) {
                  sendError = `artifact ${artifactId} 不属于当前团队（归属 team=${ownerTeamId ?? '未知'}），拒绝拉取；团队直聊仅可发送本团队的归档产出物`;
                  throw new Error(sendError);
                }
                buffer = await FileStorageService.readUploadedFile(
                  teamVersion.contentRef,
                );
                resolvedArtifact = {
                  artifactId: String(teamVersion.artifactId ?? artifactId),
                  taskId: String(art!.taskId),
                  title: art?.title ?? null,
                  contentRef: teamVersion.contentRef,
                };
              }
            }
            if (resolvedArtifact && !args.filename?.trim()) {
              resolvedFilename = this.artifactAttachmentName(
                resolvedArtifact.title,
                resolvedArtifact.contentRef,
              ).name;
            }
            if (!buffer) {
              const target = FileStorageService.normalizeFileRef(mediaRef);
              if (legacyTaskId) {
                const versions = await (
                  this.prisma as any
                ).artifactVersion.findMany({
                  where: {
                    artifact: { taskId: legacyTaskId },
                    filePath: { not: null },
                  },
                  orderBy: { createdAt: 'desc' },
                  select: { contentRef: true, filePath: true },
                });
                const hit = (
                  versions as Array<{
                    contentRef: string;
                    filePath: string | null;
                  }>
                ).find(
                  (v) =>
                    v.filePath !== null &&
                    FileStorageService.normalizeFileRef(v.filePath) === target,
                );
                if (hit) {
                  buffer = await FileStorageService.readUploadedFile(
                    hit.contentRef,
                  );
                }
              }
              if (!buffer && mediaRef.startsWith('/uploads/')) {
                try {
                  buffer = await FileStorageService.readUploadedFile(target);
                } catch (err) {
                  // ⚠️ /uploads 是**控制面**上传目录的命名空间，不是 worker 目录：
                  // agent 常把 worker 工作区文件误拼成 /uploads/<name>。文件不存在时
                  // 回退 worker 拉取；权限/路径非法等其他错误照常上抛（不回退）。
                  if ((err as { code?: string } | null)?.code !== 'ENOENT') {
                    throw err;
                  }
                  uploadReadError = (err as Error).message;
                }
              }
            }
            if (!buffer) {
              const isAbsoluteRef = mediaRef.startsWith('/');
              if (!legacyTaskId && !isAbsoluteRef) {
                // fb_0000000004：原文案「请传 taskId 后再拉取文件」自相矛盾——
                // wecom_reply schema 根本没有 taskId 参数（旧 taskId 被剥离）。
                // 到达此处 teamId 必非空（上游已 fail-fast），给可行动指引。
                sendError =
                  `无法解析${mediaKind === 'file' ? '文件' : '图片'}：media 需为以下之一——` +
                  `① worker 工作区绝对路径（/ 开头）；② 属于当前团队的已归档 ` +
                  `artifactId/fileRef（art_ 前缀）`;
                throw new Error(sendError);
              }
              const workerRow = await this.prisma.worker.findUnique({
                where: { id: ctx.workerId },
                select: { capabilities: true },
              });
              if (!workerRow) {
                sendError = '执行该任务的 worker 不存在，无法拉取文件';
                throw new Error(sendError);
              }
              buffer = await this.fetchWorkerFileFirstAvailable(
                {
                  id: ctx.workerId,
                  capabilities: workerRow.capabilities,
                },
                this.workerFileCandidates(legacyTaskId ?? '', mediaRef),
              );
            }
          } catch (e) {
            const fetchError = (e as Error).message ?? String(e);
            if (!sendError) {
              sendError = uploadReadError
                ? `${mediaKind} 文件读取失败：控制面 /uploads 未命中（${uploadReadError}），worker 拉取也失败（${fetchError}）；media 请传 worker 工作区绝对路径，或平台上传接口返回的 fileRef`
                : fetchError;
            }
            this.logger.warn(
              `wecom_reply ${mediaKind} fetch failed media=${mediaRef} teamId=${teamId} err=${sendError}`,
            );
            throw new Error(sendError);
          }
          if (!buffer) {
            sendError = `${mediaKind} 文件读取失败`;
            throw new Error(sendError);
          }
          if (typeof (adapter as any).uploadMediaBuffer !== 'function') {
            sendError = `WeCom 适配器不支持 ${mediaKind} 上传`;
            throw new Error(sendError);
          }
          mediaIdToSend = await (adapter as any).uploadMediaBuffer(
            buffer,
            mediaKind,
            resolvedFilename,
            wecomChannelId,
          );
          if (!mediaIdToSend) {
            sendError = `${mediaKind} 上传失败（uploadMedia 返回空）`;
            throw new Error(sendError);
          }
          archiveSource = {
            buffer,
            fileRef: mediaRef,
            filename: resolvedFilename,
          };
        }
        // Send：文件仅走主动推送（官方长连接协议 回复消息 无「文件消息」，
        // aibot_respond_msg 只支持 stream/markdown/card；主动推送 aibot_send_msg
        // 才列了文件消息）；图片保持 被动回复 → 主动推送 的回退顺序。
        let internalId: string | null = null;
        try {
          const ext = activeExternal;
          if (ext) internalId = ext.id;
        } catch {}
        if (
          mediaKind !== 'file' &&
          internalId &&
          typeof (adapter as any).replyMedia === 'function'
        ) {
          wecomSent = await (adapter as any).replyMedia(
            internalId,
            mediaKind,
            mediaIdToSend,
          );
          if (!wecomSent)
            this.logger.warn(
              `wecom_reply replyMedia returned false internalId=${internalId} fallback to sendMediaMessage`,
            );
        }
        if (
          !wecomSent &&
          typeof (adapter as any).sendMediaMessage === 'function'
        ) {
          wecomSent = await (adapter as any).sendMediaMessage(
            wecomChannelId,
            mediaKind,
            mediaIdToSend,
            pushAddress(),
          );
        }
        if (!wecomSent) {
          sendError =
            mediaKind === 'file'
              ? 'file 发送失败（主动推送 sendMediaMessage 失败，见服务端日志 errcode/errmsg）'
              : `${mediaKind} 发送失败（replyMedia/sendMediaMessage 均失败）`;
          this.logger.warn(
            `wecom_reply ${mediaKind} both methods failed teamId=${teamId} mediaId=${mediaIdToSend} internalId=${internalId ?? 'null'} channel=${wecomChannelId}`,
          );
          throw new Error(sendError);
        }
        // 企微已发出 → 把同一份字节归档到文档站并生成附件元数据，随镜像消息落入团队群聊。
        // 失败仅 warn：不影响已送达的企微回复与群聊镜像（与 group_post 归档降级一致）。
        if (archiveSource) {
          if (
            resolvedArtifact &&
            (resolvedArtifact.contentRef.startsWith('/uploads/') ||
              /^https?:\/\//i.test(resolvedArtifact.contentRef))
          ) {
            const url = FileStorageService.normalizeFileRef(
              resolvedArtifact.contentRef,
            );
            const meta = this.artifactAttachmentName(
              resolvedArtifact.title,
              resolvedArtifact.contentRef,
            );
            mirrorAttachment = {
              attachmentUrl: url,
              attachmentName: resolvedFilename || meta.name,
              attachmentType:
                FileStorageService.extractExtension(
                  resolvedFilename || meta.name,
                ) ?? meta.ext,
              artifactId: resolvedArtifact.artifactId,
              taskId: resolvedArtifact.taskId,
            };
          } else {
            mirrorAttachment = await this.archiveWecomMediaAttachment(
              legacyTaskId,
              archiveSource.buffer,
              archiveSource.fileRef,
              archiveSource.filename,
            );
          }
        }
        mirrorContent = {
          text: mirrorText || rawText || `[${mediaKind}] ${resolvedFilename}`,
          msgtype: mediaKind,
          mediaId: mediaIdToSend,
          filename: resolvedFilename,
          parts: [],
        };
      }
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (!sendError) sendError = msg;
      this.logger.warn(
        `wecom_reply send failed teamId=${teamId} msgtype=${msgtype} err=${msg} stack=${(e as Error).stack?.slice(0, 800) ?? ''} card=${String(JSON.stringify(resolvedCard ?? args.card) ?? 'null').slice(0, 1200)}`,
      );
      if (!mirrorContent) {
        mirrorContent = {
          text: mirrorText || rawText || `[${msgtype}]`,
          msgtype,
          card: resolvedCard,
          error: sendError,
          parts: [],
        };
      }
    }
    if (!wecomSent) {
      const detail = sendError ? ` 详情: ${sendError.slice(0, 400)}` : '';
      const cardPreview = resolvedCard
        ? ` card=${JSON.stringify(resolvedCard).slice(0, 600)}`
        : '';
      this.logger.warn(
        `wecom_reply wecom send failed teamId=${teamId} channel=${wecomChannelId} msgtype=${msgtype}${detail}${cardPreview}`,
      );
      if (!mirrorContent) {
        mirrorContent = {
          text: mirrorText || rawText || `[${msgtype}]`,
          msgtype,
          card: resolvedCard,
          error: sendError,
          articles: args.articles,
          parts: [],
        };
      } else if (sendError && !(mirrorContent as any).error) {
        (mirrorContent as any).error = sendError;
      }
    }
    if (!mirrorContent) {
      mirrorContent = { text: mirrorText, msgtype, parts: [] };
    }
    try {
      if (legacyTaskId) {
        (adapter as any).consumePendingOperatorForTask?.(legacyTaskId);
      }
    } catch {}

    let mirrorMessageId: string | null = null;
    let groupChannelId: string | null = null;
    /**
     * 群聊镜像**恒开**（2026-11-16 纠正）。
     *
     * 此前曾按 `chattype === 'single'` 跳过镜像，动机是「用户私聊成员时回复不该出现在群里」——
     * 但那个判断把两种不同场景混为一谈：
     *   1) **vteam 平台私聊入口**（点成员头像）——真私聊，消息只在 DM；
     *   2) **企微等外部渠道**——消息本身就落在团队群聊里（入站走 team_group），
     *      其回复理应同样出现在群里，否则群里只看到用户提问、看不到 agent 答复。
     * `chattype` 是**企微侧**的会话类型（用户私聊机器人 vs 群内 @机器人），**无法**区分
     * 「vteam 平台私聊」；用它来跳过镜像必然误伤场景 2。
     *
     * 因此：`wecom_reply` 一律镜像到团队群聊（保持既有语义）。若某个来源确实不该进群，
     * 应由调用方不调 `wecom_reply` 或走不绑群的渠道，而不是在这里按 chattype 猜。
     */
    try {
      const groupCh =
        (await this.findTeamGroupChannel(teamId)) ??
        (await this.ensureTeamGroupChannelByTeam(teamId));
      if (groupCh) {
        groupChannelId = groupCh.id;
        const senderAgentId = await this.resolveTeamSenderAgentId(
          teamId,
          instanceId,
        );
        const placeholderOwnerWhere = {
          senderId: senderAgentId,
          senderInstanceId: instanceId,
        };
        const placeholderFreshAfter = new Date(
          Date.now() - WECOM_OPERATOR_TTL_MS,
        );
        let placeholder: { id: string } | null = null;
        try {
          placeholder = await (this.prisma as any).message.findFirst({
            where: {
              ...placeholderOwnerWhere,
              channelId: groupCh.id,
              senderType: { in: [SENDER_TYPE.agent, SENDER_TYPE.system] },
              status: MESSAGE_STATUS.processing,
              createdAt: { gte: placeholderFreshAfter },
            },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          });
        } catch {}
        if (!placeholder) {
          try {
            const ext = await (this.prisma as any).message.findFirst({
              where: {
                channelId: groupCh.id,
                senderType: SENDER_TYPE.external,
              },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            });
            if (ext?.createdAt) {
              placeholder = await (this.prisma as any).message.findFirst({
                where: {
                  ...placeholderOwnerWhere,
                  channelId: groupCh.id,
                  senderType: { in: [SENDER_TYPE.agent, SENDER_TYPE.system] },
                  createdAt: {
                    gt: ext.createdAt,
                    gte: placeholderFreshAfter,
                  },
                },
                orderBy: { createdAt: 'desc' },
                select: { id: true },
              });
            }
          } catch {}
        }
        if (placeholder) {
          const updated = await (this.prisma as any).message.update({
            where: { id: placeholder.id },
            data: {
              content: mirrorContent as any,
              status: MESSAGE_STATUS.sent,
              senderId: senderAgentId,
              senderInstanceId: instanceId,
              ...this.attachmentMessageFields(mirrorAttachment),
            },
          });
          mirrorMessageId = updated.id;
          await this.realtime.broadcast(
            EVENT_TYPES.CHAT_MESSAGE_NEW,
            { message: this.toMessageDto(updated as any) },
            { type: 'channel', id: groupCh.id },
          );
          this.logger.log(
            `wecom_reply placeholder updated teamId=${teamId} placeholderId=${placeholder.id} -> mirrorTextLen=${(mirrorContent.text ?? '').length} msgtype=${msgtype}`,
          );
        } else {
          const msg = await (this.prisma as any).message.create({
            data: {
              id: await this.idGen.nextId(MESSAGE_ID_PREFIX),
              channelId: groupCh.id,
              taskId: null,
              senderType: SENDER_TYPE.agent,
              senderId: senderAgentId,
              senderInstanceId: instanceId,
              content: mirrorContent as any,
              mentions: null,
              status: MESSAGE_STATUS.sent,
              ...this.attachmentMessageFields(mirrorAttachment),
            },
          });
          mirrorMessageId = msg.id;
          await this.realtime.broadcast(
            EVENT_TYPES.CHAT_MESSAGE_NEW,
            { message: this.toMessageDto(msg as any) },
            { type: 'channel', id: groupCh.id },
          );
        }
      }
    } catch (e) {
      this.logger.warn(`wecom_reply mirror failed: ${(e as Error).message}`);
    }

    // 待应答账本销账（问题 2）：企微侧确实发出后，按正文引用的消息 id 与
    // replyToUser 显式对象销账；失败只是少销一次账（下轮清单/催办仍在），不阻断回复。
    if (wecomSent && this.externalQuestions) {
      try {
        await this.externalQuestions.settleByReply({
          teamId,
          responderInstanceId: instanceId,
          text: rawText,
          replyToUser,
          answeredMessageId: mirrorMessageId,
        });
      } catch (e) {
        this.logger.warn(
          `wecom_reply 待答销账失败 teamId=${teamId}: ${(e as Error).message}`,
        );
      }
    }

    if (wecomSent && mirrorMessageId) {
      return {
        content: [
          {
            type: 'text',
            text: `已回复企微用户${fromName ? ` @${fromName}` : ''} 并同步到团队群聊。重要：回复已完成，请直接结束本轮，不要再输出任何总结或重复回复（不要生成 final answer）。`,
          },
        ],
        isError: false,
        messageId: mirrorMessageId,
        channelId: groupChannelId,
        wecomSent: true,
      };
    } else if (wecomSent) {
      return {
        content: [
          {
            type: 'text',
            text: `已发送到企微${fromName ? ` @${fromName}` : ''}（群聊同步失败）。重要：回复已完成，请直接结束本轮，不要再输出任何总结或重复回复。`,
          },
        ],
        isError: false,
        wecomSent: true,
      };
    }
    const failDetail = sendError ? ` 失败原因: ${sendError.slice(0, 400)}` : '';
    return {
      content: [
        {
          type: 'text',
          text: `已同步到团队群聊（企微发送失败，请检查 WeCom 通道绑定与在线状态）。${failDetail}重要：回复已同步，请直接结束本轮，不要再输出重复回复。`.trim(),
        },
      ],
      isError: true,
      messageId: mirrorMessageId ?? undefined,
      channelId: groupChannelId,
      wecomSent: false,
    };
  }

  /**
   * channel_send：向当前团队绑定的通知渠道发送文本（webhook / wecom_group_robot）。
   * - 入参仅 target(id/name, nc_ 前缀) + text(≤4000)，作用域从 worker 会话上下文解析。
   * - text 越界 → 返回结构化错误文本（不抛断会话）。
   * - outboundDispatcher.sendToChannelByIdOrName 按任务所属团队查询 NotificationChannel (nc_) + TeamNotificationChannel 绑定；
   *   失败返回错误文本 + isError:true——UI/客户端据此正确判失败（历史误解：曾认为
   *   isError:true 会 abort agent session，2026-10-13 值班群事故实证不会：MCP -32602
   *   错误（part status=error）后 agent 照常继续整轮）。错误文本仍作为 content 返回，
   *   模型可自行重试或改道。
   *
   * 作用域解析（缺陷 2）：渠道绑定是**团队级**概念，故先按任务解析、无任务时**退团队**
   * （团队会话无任务时此前直接报「无法解析当前任务上下文」，把模型引向查任务上下文
   * 而不是查渠道绑定）。两种失败条件分开表达并列出可用渠道：
   * ① 团队未绑定任何通知渠道 → 明确报「未绑定」；
   * ② 渠道名不存在 → 报「不存在/未绑定」+ 该团队**可用渠道清单**。
   */
  async channelSend(
    ctx: PlatformMcpContext,
    args: {
      target: string;
      msgtype?: string;
      text?: string;
      media?: string;
      filename?: string;
      articles?: Array<{
        title: string;
        description?: string;
        url?: string;
        picurl?: string;
      }>;
      card?: unknown;
      selfInstanceId?: string;
      selfSessionId?: string;
    },
  ): Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  }> {
    const target = args.target?.trim() ?? '';
    const text = args.text ?? '';
    const msgtypeRaw = (args.msgtype ?? 'markdown').trim().toLowerCase();
    const msgtype = [
      'text',
      'markdown',
      'markdown_v2',
      'image',
      'news',
      'file',
      'voice',
      'template_card',
    ].includes(msgtypeRaw)
      ? (msgtypeRaw as OutboundMessageKind)
      : 'markdown';
    if (!target) {
      return {
        content: [{ type: 'text', text: '发送失败: target 不能为空' }],
        isError: true,
      };
    }
    if (text.length > 4000) {
      return {
        content: [{ type: 'text', text: '发送失败: text 长度超过 4000 字符' }],
        isError: true,
      };
    }
    if (
      (msgtype === 'text' ||
        msgtype === 'markdown' ||
        msgtype === 'markdown_v2') &&
      !text
    ) {
      return {
        content: [{ type: 'text', text: '发送失败: text 不能为空' }],
        isError: true,
      };
    }
    if (
      (msgtype === 'image' || msgtype === 'file' || msgtype === 'voice') &&
      !(args.media ?? '').trim()
    ) {
      return {
        content: [
          { type: 'text', text: `发送失败: ${msgtype} 需要 media 参数` },
        ],
        isError: true,
      };
    }
    if (msgtype === 'news' && (args.articles ?? []).length === 0) {
      return {
        content: [{ type: 'text', text: '发送失败: news 需要 articles' }],
        isError: true,
      };
    }
    if (msgtype === 'template_card' && args.card === undefined) {
      return {
        content: [
          { type: 'text', text: '发送失败: template_card 需要 card 参数' },
        ],
        isError: true,
      };
    }
    if (!this.outboundDispatcher) {
      return {
        content: [{ type: 'text', text: '发送失败: 出站分发器未就绪' }],
        isError: true,
      };
    }
    let taskId: string | null = null;
    let teamId: string | null = null;
    let memberId: string | null = null;
    try {
      /**
       * 上下文来源：优先**指定会话**（`selfSessionId`），否则按 worker 会话推断。
       *
       * 2026-11-17：原先无条件取「最近一条会话」，一台 worker 挂多个成员会话时必然取错或
       * 判不出（agent 实测 403 且 schema 里没有可传的身份字段 → 无解）。现在：
       * - 传了 `selfSessionId` → 精确定位该会话；
       * - 没传且 worker 上有多条会话 → 明确报错要求指定（不猜）。
       */
      const ref = (args.selfSessionId ?? '').trim();
      let session: {
        taskId: string | null;
        teamId: string | null;
        memberId: string | null;
      } | null = null;
      if (ref) {
        session = await (this.prisma as any).session.findFirst({
          where: ref.startsWith('ses_') ? { instanceRef: ref } : { id: ref },
          select: { taskId: true, teamId: true, memberId: true },
        });
        if (!session) {
          return {
            content: [
              {
                type: 'text',
                text:
                  `发送失败: 无法识别会话 ${ref}（支持 s_ 平台主键 / ses_ 引擎会话 id）。` +
                  '请改用 group_post/notify_agent，或不传 selfSessionId 由平台按会话推断。',
              },
            ],
            isError: true,
          };
        }
      } else {
        /**
         * 没指定会话时按调用方缩小范围（2026-11-17）：传了 `selfInstanceId`（mbr_）就先
         * 展开该成员的席位，只在这些席位对应的会话里选 —— 否则同机别的成员的会话会被
         * 误当成"多会话歧义"。
         */
        const self = (args.selfInstanceId ?? '').trim();
        let scopeWhere: Record<string, unknown> = { workerId: ctx.workerId };
        if (self.startsWith('mbr_')) {
          const seats = ((await (this.prisma as any).teamMember.findMany({
            where: { memberId: self },
            select: { id: true },
          })) ?? []) as Array<{ id: string }>;
          const seatIds = seats.map((x) => x.id);
          if (seatIds.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: `发送失败: 成员 ${self} 在任何团队都没有席位，无法定位通知渠道。`,
                },
              ],
              isError: true,
            };
          }
          scopeWhere = {
            workerId: ctx.workerId,
            teamMemberId: { in: seatIds },
          };
        } else if (self.startsWith('tmm_')) {
          scopeWhere = { workerId: ctx.workerId, teamMemberId: self };
        }
        const recent = (await (this.prisma as any).session.findMany({
          where: scopeWhere,
          orderBy: { createdAt: 'desc' },
          take: 2,
          select: { taskId: true, teamId: true, memberId: true },
        })) as Array<{
          taskId: string | null;
          teamId: string | null;
          memberId: string | null;
        }>;
        if (recent.length > 1) {
          return {
            content: [
              {
                type: 'text',
                text:
                  `发送失败: worker ${ctx.workerId} 上存在多个会话，无法确定用哪个通知渠道。` +
                  '请传 selfSessionId（你的会话 id）指定；或改用 group_post/notify_agent。',
              },
            ],
            isError: true,
          };
        }
        session = recent[0] ?? null;
      }
      taskId = session?.taskId ?? null;
      teamId = session?.teamId ?? null;
      // P5：成员全局会话优先按成员绑定解析通知渠道（D16/Q26）。
      memberId = session?.memberId ?? null;
    } catch {}
    if (!taskId && !teamId) {
      return {
        content: [
          {
            type: 'text',
            text:
              '发送失败: 无法解析当前任务上下文（本次调用既不在任务会话也不在团队会话内：' +
              'channel_send 需要任务/团队上下文来定位已绑定的通知渠道；' +
              '请在有任务或团队的会话中调用，或改用 group_post/notify_agent 发到群聊）',
          },
        ],
        isError: true,
      };
    }
    try {
      if (taskId) {
        await this.assertWorkerTask(ctx, taskId, args.selfInstanceId);
      } else {
        await this.assertWorkerTeam(ctx, teamId as string, args.selfInstanceId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `发送失败: ${msg}` }],
        isError: true,
      };
    }
    try {
      let media: { buffer: Buffer; filename: string } | undefined;
      if (msgtype === 'image' || msgtype === 'file' || msgtype === 'voice') {
        const mediaRef = (args.media ?? '').trim();
        const buffer = await this.resolveOutboundMediaBuffer(
          ctx,
          taskId,
          mediaRef,
        );
        media = {
          buffer,
          filename:
            args.filename?.trim() ||
            mediaRef.split(/[\\/]/).pop() ||
            (msgtype === 'image' ? 'image.png' : 'file.bin'),
        };
      }
      const message: OutboundMessage = {
        kind: msgtype,
        text,
        ...(media ? { media } : {}),
        ...(args.articles ? { articles: args.articles } : {}),
        ...(args.card !== undefined
          ? { card: args.card as Record<string, unknown> }
          : {}),
      };
      await this.outboundDispatcher.sendToChannelByIdOrName(
        taskId,
        target,
        message,
        { teamId, ...(memberId ? { memberId } : {}) },
      );
      const preview =
        msgtype === 'image' || msgtype === 'file' || msgtype === 'voice'
          ? `${msgtype} ${media?.filename ?? ''}`.trim()
          : msgtype === 'news'
            ? `news ${args.articles?.length ?? 0} 条`
            : msgtype === 'template_card'
              ? 'template_card'
              : text.slice(0, 100);
      return {
        content: [{ type: 'text', text: `已发送至渠道 ${target}: ${preview}` }],
        isError: false,
      };
    } catch (err: unknown) {
      // 渠道域的可辨失败（缺陷 2）：分开表达「未绑定」与「渠道名不存在」，后者附可用渠道清单。
      if (err instanceof NotificationChannelNotBoundError) {
        return {
          content: [
            {
              type: 'text',
              text:
                `发送失败: ${err.message}（渠道未绑定：无法定位发送目标）` +
                `；可用渠道：${err.available.length > 0 ? err.available.join('、') : '无'}` +
                `；请先在平台「通知渠道」为团队 ${err.teamId} 绑定渠道后再调用 channel_send`,
            },
          ],
          isError: true,
        };
      }
      if (err instanceof NotificationChannelNotFoundError) {
        return {
          content: [
            {
              type: 'text',
              text:
                `发送失败: ${err.message}（渠道名不存在或未绑定到该团队）` +
                `；可用渠道：${err.available.length > 0 ? err.available.join('、') : '无'}`,
            },
          ],
          isError: true,
        };
      }
      let msg: string;
      if (err instanceof Error) {
        msg = err.message;
      } else if (
        err &&
        typeof err === 'object' &&
        'getResponse' in (err as Record<string, unknown>)
      ) {
        try {
          const resp = (
            err as { getResponse(): unknown }
          ).getResponse() as unknown;
          if (
            resp &&
            typeof resp === 'object' &&
            'message' in (resp as Record<string, unknown>)
          ) {
            msg = String((resp as { message: string }).message);
          } else if (typeof resp === 'string') {
            msg = resp;
          } else {
            msg = String(resp);
          }
        } catch {
          msg = String(err);
        }
      } else {
        msg = String(err);
      }
      return {
        content: [{ type: 'text', text: `发送失败: ${msg}` }],
        isError: true,
      };
    }
  }

  /**
   * channel_send 的 media 读取（image/file/voice）：解析顺序与 wecom_reply 一致
   * （artifactId/任务归档 → 控制面 /uploads → 调用方 worker 工作区）。
   * 两个来源都失败时错误信息同时带上两边原因，避免又一次「裸 ENOENT」无从排查。
   */
  private async resolveOutboundMediaBuffer(
    ctx: PlatformMcpContext,
    taskId: string | null,
    mediaRef: string,
  ): Promise<Buffer> {
    if (!mediaRef) throw new Error('media 不能为空');
    const target = FileStorageService.normalizeFileRef(mediaRef);
    let buffer: Buffer | null = null;

    if (taskId && mediaRef.startsWith('art_')) {
      const artifactId = mediaRef.split('@')[0].split('/')[0].split('?')[0];
      const direct = await (this.prisma as any).artifactVersion.findFirst({
        where: { artifactId, artifact: { taskId } },
        orderBy: { version: 'desc' },
        select: { contentRef: true },
      });
      if (direct?.contentRef) {
        buffer = await FileStorageService.readUploadedFile(direct.contentRef);
      }
    }
    if (!buffer && taskId) {
      const versions = await (this.prisma as any).artifactVersion.findMany({
        where: { artifact: { taskId }, filePath: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { contentRef: true, filePath: true },
      });
      const hit = (
        versions as Array<{ contentRef: string; filePath: string | null }>
      ).find(
        (v) =>
          v.filePath !== null &&
          FileStorageService.normalizeFileRef(v.filePath) === target,
      );
      if (hit) {
        buffer = await FileStorageService.readUploadedFile(hit.contentRef);
      }
    }

    let uploadReadError: string | null = null;
    if (!buffer && mediaRef.startsWith('/uploads/')) {
      try {
        buffer = await FileStorageService.readUploadedFile(target);
      } catch (err) {
        // 文件不存在 → 回退 worker；权限等其它错误照常上抛。
        if ((err as { code?: string } | null)?.code !== 'ENOENT') {
          throw err;
        }
        uploadReadError = (err as Error).message;
      }
    }

    if (!buffer) {
      const workerRow = await this.prisma.worker.findUnique({
        where: { id: ctx.workerId },
        select: { capabilities: true },
      });
      if (!workerRow) {
        throw new Error('执行该任务的 worker 不存在，无法拉取文件');
      }
      try {
        buffer = await this.fetchWorkerFileFirstAvailable(
          { id: ctx.workerId, capabilities: workerRow.capabilities },
          this.workerFileCandidates(taskId ?? '', mediaRef),
        );
      } catch (err) {
        const fetchError = (err as Error).message ?? String(err);
        throw new Error(
          uploadReadError
            ? `文件读取失败：控制面 /uploads 未命中（${uploadReadError}），worker 拉取也失败（${fetchError}）；media 请传 worker 工作区绝对路径，或平台上传接口返回的 fileRef`
            : fetchError,
        );
      }
    }
    return buffer;
  }

  /**
   * team_add_member 确认回调执行（**恒团队级**）：确认（answers 首项=「确认」）→
   * teamsService.addMember(teamId, {agentId, alias?, workDir?})；拒绝 → 不执行。
   * 「{alias} 已加入团队」群系统消息由 TeamsService 自行落库广播，此处不重复；
   * 增员与任务状态无关，不再走 tasksService.updateTeam，也无 task_event 审计。
   */
  private async handleTeamAddResolved(args: {
    teamId: string;
    agentId: string;
    alias?: string;
    workDir?: string;
    answers: string[][] | null;
    actor: { type: string; id: string };
  }): Promise<void> {
    const confirmed = args.answers?.[0]?.[0] === '确认';
    if (!confirmed) {
      this.logger.log(
        `[team-add] 增员被拒绝，不执行：team=${args.teamId} agent=${args.agentId}`,
      );
      return;
    }
    if (!this.teamsService) {
      throw new ServiceUnavailableException('团队服务未就绪，无法执行增员');
    }
    await this.teamsService.addMember(args.teamId, {
      agentId: args.agentId,
      ...(args.alias ? { alias: args.alias } : {}),
      ...(args.workDir ? { workDir: args.workDir } : {}),
    });
    this.logger.log(
      `[team-add] 增员确认执行：team=${args.teamId} agent=${args.agentId} 已加入团队（actorType=${args.actor.type}）`,
    );
  }

  /** submit_artifact doc/file 路径：worker 拉取（read_file 抛错语义）→ 落盘 uploads → 归档。 */
  private async submitFileArtifact(
    ctx: PlatformMcpContext,
    taskId: string,
    title: string,
    fileRef: string,
    category?: string,
    authorAgentId?: string | null,
  ): Promise<{
    artifactId: string;
    version: number;
    status: 'created' | 'appended' | 'duplicate';
  }> {
    const workerRow = await this.prisma.worker.findUnique({
      where: { id: ctx.workerId },
      select: { capabilities: true },
    });
    if (!workerRow) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
        message: '执行该任务的 worker 不存在，无法拉取文件',
      });
    }
    const buffer = await this.fetchWorkerFileFirstAvailable(
      { id: ctx.workerId, capabilities: workerRow.capabilities },
      this.workerFileCandidates(taskId, fileRef),
    );

    if (/\.tsx$/i.test(fileRef)) {
      const issues = validateTsxPrototype(buffer.toString('utf8'));
      if (issues.length > 0) {
        throw new BadRequestException({
          code: PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
          message: `TSX 原型预检失败（请根据以下提示修复后重新提交）：\n${issues.map((i) => `- ${i}`).join('\n')}`,
        });
      }
    }

    const name = fileRef.split(/[\\/]/).pop() || 'artifact';
    const stored = await FileStorageService.saveBufferFile(buffer, name);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    return this.artifactsService.archiveFile(
      taskId,
      {
        fileRef,
        storedUrl: stored.url,
        storedName: stored.name,
        sha256,
        title,
        authorAgentId: authorAgentId ?? undefined,
      },
      category,
    );
  }

  /** submit_artifact text 结果归一：append 返回 → {artifactId, version, status}。 */
  private toSubmitResult(result: { status: string; artifact?: unknown }): {
    artifactId: string;
    version: number;
    status: 'created' | 'appended' | 'duplicate';
  } {
    const artifact = (result.artifact ?? {}) as {
      id?: string;
      currentVersion?: number;
    };
    const version = artifact.currentVersion ?? 1;
    const status =
      result.status === 'duplicate'
        ? ('duplicate' as const)
        : version === 1
          ? ('created' as const)
          : ('appended' as const);
    return { artifactId: artifact.id ?? '', version, status };
  }

  /** 任务归属团队 id（任务维度实例读统一经团队成员表；任务不存在 → 404，无归属 → null）。 */
  private async teamIdOfTask(taskId: string): Promise<string | null> {
    const row = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    if (row === null) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    return (row as { teamId?: string | null } | null)?.teamId ?? null;
  }

  /**
   * 归属校验（tools/call 前置，设计文档 §4.2）：该 worker 是否有任务归属团队的团队会话。
   * - 无 Session → 403 `PLATFORM_MCP_FORBIDDEN`；缺 workerId → 403 `PLATFORM_MCP_MISSING_WORKER_ID`。
   * - selfInstanceId（落库类工具必填）：必须是该团队会话绑定的成员（session.teamMemberId，
   *   单成员单会话唯一身份）→ 不一致 403 `PLATFORM_MCP_FORBIDDEN`
   *   （防伪造/跨实例冒充：调用方必须声明自己的成员 id）。
   * - 多成员任务（团队下多成员会话并存）：selfInstanceId 提供时按成员精确匹配 session。
   *   无匹配 → 403 禁止跨任务访问（安全不降级）。
   * 返回成员 id（senderInstanceId 落库用；senderId=agent id 由 resolveSenderAgentId 解析）。
   */
  private async assertWorkerTask(
    ctx: PlatformMcpContext,
    taskId: string,
    selfInstanceId?: string,
  ): Promise<string> {
    // delivery-family 工具 taskId 必填：缺失时给干净 400（非 500），指引模型补任务上下文。
    if (!taskId) {
      throw new BadRequestException('该工具需要任务上下文');
    }
    if (!ctx.workerId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.MISSING_WORKER_ID,
        message: '缺少 x-worker-id header',
      });
    }
    // 快路径（防冒充增强校验）：内存中「该 worker 正在执行该任务」的实例集合命中即放行，
    // 省一次 DB 往返。内存集合可能因并发/判死竞态陈旧，故下面仍以 DB 为准。
    if (selfInstanceId !== undefined) {
      const active = this.workerDispatcher.isAgentExecuting(
        ctx.workerId,
        taskId,
      );
      if (active !== null && active.has(selfInstanceId)) {
        return selfInstanceId;
      }
    }
    const authTeamId = await this.teamIdOfTask(taskId);
    if (!authTeamId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '该 worker 无此任务会话，禁止跨任务访问',
      });
    }
    /**
     * 归属校验（2026-11-17 支持成员级身份，与 assertWorkerTeam 同口径）：
     * 显式 `tmm_` 走既有 session 校验路径（历史行为不变）；
     * `mbr_` 或省略 → resolveCallerSeat 解析到 task 所属团队的席位。
     */
    if (!selfInstanceId || !selfInstanceId.startsWith('tmm_')) {
      const { seatId } = await this.resolveCallerSeat(
        ctx,
        authTeamId,
        selfInstanceId,
      );
      return seatId;
    }
    // ── 以下为既有 tmm_ 路径（保持不变）────────────────────────────────────
    let session = await this.prisma.session.findFirst({
      where: {
        teamId: authTeamId,
        workerId: ctx.workerId,
        teamMemberId: selfInstanceId,
      },
      select: { id: true, agentId: true, teamMemberId: true },
    });
    if (!session) {
      const adopted = await this.adoptOrphanedSession(ctx, {
        teamId: authTeamId,
        selfInstanceId,
      });
      if (adopted) {
        session = {
          id: adopted.id,
          agentId: adopted.agentId,
          teamMemberId: adopted.teamMemberId,
        };
      }
    }
    if (!session) {
      // 跨群放宽（2026-11-17）：席位属于任务所属团队即放行（不要求本 worker 有该团队会话）。
      const seat = await (this.prisma as any).teamMember.findFirst({
        where: { id: selfInstanceId, teamId: authTeamId },
        select: { id: true },
      });
      if (seat) {
        return selfInstanceId;
      }
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `selfInstanceId（${selfInstanceId}）不在该 worker 当前执行任务（${taskId}）的活跃成员集合中，且该席位不属于该任务所属团队，禁止冒充`,
      });
    }
    const instanceId = session.teamMemberId ?? session.agentId;
    if (instanceId !== selfInstanceId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `selfInstanceId 与执行该任务的实例（${instanceId}）不一致，禁止冒充`,
      });
    }
    return instanceId;
  }

  /**
   * team-free-chat 双上下文解析（5 个 team-free 工具 + task_create 共用）。
   * taskId 优先走任务维度（任务归属团队的团队会话归属）；无 taskId 时 teamId
   * 走团队维度（teamId/teamMemberId 会话归属）；双空 → 干净 400；两个维度之间无回退，
   * 归属不匹配 → 403。
   */
  private async resolveExecContext(
    ctx: PlatformMcpContext,
    args: { taskId?: string; teamId?: string; selfInstanceId?: string },
  ): Promise<ExecContext> {
    if (typeof args.taskId === 'string' && args.taskId.startsWith('tm_')) {
      throw new BadRequestException(
        '团队会话请传 teamId，不要传 taskId（taskId 是任务 ID，t_ 前缀）',
      );
    }
    if (typeof args.teamId === 'string' && args.teamId.startsWith('t_')) {
      throw new BadRequestException(
        '任务上下文请传 taskId，不要传 teamId（teamId 是团队 ID，tm_ 前缀）',
      );
    }
    if (args.taskId) {
      const instanceId = await this.assertWorkerTask(
        ctx,
        args.taskId,
        args.selfInstanceId,
      );
      return { kind: 'task', taskId: args.taskId, callerId: instanceId };
    }
    if (args.teamId) {
      const { memberId } = await this.assertWorkerTeam(
        ctx,
        args.teamId,
        args.selfInstanceId,
      );
      return { kind: 'team', teamId: args.teamId, callerId: memberId };
    }
    throw new BadRequestException('该工具需要任务上下文');
  }

  /**
   * 工具权限门（opencode-native-permissions-and-fixes todo 3）的调用方解析。
   *
   * **复用 `resolveExecContext`**（与各 handler / dispatcher 同一归属校验，不新增第二套
   * 绑定逻辑）：传了 taskId/teamId 的工具走既有 task/team 维度解析（tm_ 误传 400、
   * 跨任务/冒充 403 语义原样保留），返回 `ExecContext.callerId`（tmm_ 成员 id）。
   *
   * 仅有的补充路径：args **双空**（`channel_send` 无任何身份入参；`wecom_reply` /
   * team-free 工具可缺省上下文）→ **必须显式带 `selfInstanceId`**，按该成员自己的
   * 会话唯一解析（`SESSION.findFirst({teamMemberId: selfInstanceId, workerId})`，
   * 最近一条），命中 taskId → `assertWorkerTask`；命中 teamId → `assertWorkerTeam`；
   * 仅 teamMemberId → 校验后返回。
   *
   * **M0 fail-closed（安全修复）**：已停用「按该 worker 最近一次会话回填」启发式——
   * 同一 worker 并发多个会话时最近会话可能属于别的成员/团队，会把调用归属到别人的
   * 任务或团队（跨空间越权的直接路径）。因此双空且未传 `selfInstanceId`、或传了
   * `selfInstanceId` 却解析不到唯一会话 → **403 `PLATFORM_MCP_TOOL_NOT_PERMITTED`**
   * （契约 §4：服务端是平台工具的唯一闸门，todos 4/5 后不得 pass-through）。
   */
  async resolveToolCallerId(
    ctx: PlatformMcpContext,
    args: { taskId?: string; teamId?: string; selfInstanceId?: string },
  ): Promise<string> {
    if (args.taskId || args.teamId) {
      const exec = await this.resolveExecContext(ctx, args);
      return exec.callerId;
    }
    return (await this.resolveSessionFallback(ctx, args)).callerId;
  }

  /**
   * 双空上下文回填（task-11）：与 `resolveToolCallerId` 共用同一会话解析实现
   * （`resolveSessionFallback`），单点 precedence，不做第二套绑定逻辑。
   * 显式 taskId/teamId → `resolveExecContext` 全量校验（tm_ 误传 400、mismatch 403
   * 原样）；双空且**显式传了 selfInstanceId** → 只按该成员自己的会话回填 ids 并随
   * callerId 一并返回，调用方（controller）在 gate 与 handler 前合并入参。
   * 双空且无 selfInstanceId / selfInstanceId 无法唯一解析 → fail-closed 403
   * `PLATFORM_MCP_TOOL_NOT_PERMITTED`（M0：不再按 worker 最近会话猜测归属）。
   */
  async resolveToolCallerWithContext(
    ctx: PlatformMcpContext,
    args: { taskId?: string; teamId?: string; selfInstanceId?: string },
  ): Promise<{ callerId: string; taskId?: string; teamId?: string }> {
    if (args.taskId || args.teamId) {
      const exec = await this.resolveExecContext(ctx, args);
      return { callerId: exec.callerId };
    }
    return this.resolveSessionFallback(ctx, args);
  }

  /**
   * 双空上下文会话解析（`resolveToolCallerId` 与 `resolveToolCallerWithContext` 共用）。
   *
   * M0 fail-closed 语义：
   * - 双空且**未显式提供 selfInstanceId**：没有任何确定的调用方身份，直接 403
   *   `PLATFORM_MCP_TOOL_NOT_PERMITTED`（不再按「worker 最近会话」启发式猜测；
   *   同一 worker 并发多会话时最近会话属于别人的成员/团队，归错即越权）。
   * - 显式 selfInstanceId：只按该成员**自己的**会话解析（`teamMemberId + workerId`
   *   最近一条）；任务关闭后 workerId 被 reset 清空的场景走「唯一未绑定会话 adopt」
   *   （仍按 selfInstanceId 精确匹配且要求唯一，不采纳他人会话）。
   * - 以上都解析不到 → 403 fail-closed，调用方改显式传 taskId/teamId 即可恢复。
   */
  private async resolveSessionFallback(
    ctx: PlatformMcpContext,
    args: { selfInstanceId?: string },
  ): Promise<{ callerId: string; taskId?: string; teamId?: string }> {
    const rawSelf = (args.selfInstanceId ?? '').trim();
    if (!rawSelf) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.TOOL_NOT_PERMITTED,
        message:
          '无法解析调用方身份：工具调用未显式提供 taskId/teamId，也未提供 selfInstanceId，' +
          '按 fail-closed 策略拒绝调用。请显式传 taskId（任务工具）或 teamId（团队工具）后重试。',
      });
    }
    // 成员级身份（mbr_）→ 展开成该成员的全部席位（tmm_）；确保按成员 id 调用时
    // 只采纳自己的会话，绝不回退命中别人的最近会话（2026-11-17 事故修复 + M0 fail-closed）。
    const isMemberId = rawSelf.startsWith('mbr_');
    const memberSeatIds: string[] = isMemberId
      ? (
          ((await (this.prisma as any).teamMember.findMany({
            where: { memberId: rawSelf },
            select: { id: true },
          })) ?? []) as Array<{ id: string }>
        ).map((x) => x.id)
      : [];

    const sessionSelect = {
      taskId: true,
      teamId: true,
      teamMemberId: true,
      agentId: true,
    } as const;

    // ① selfInstanceId 精确维度：只认调用方**自己的**会话（最近一条）。
    const ownWhere = isMemberId
      ? memberSeatIds.length > 0
        ? { teamMemberId: { in: memberSeatIds }, workerId: ctx.workerId }
        : null
      : { teamMemberId: rawSelf, workerId: ctx.workerId };
    const own = ownWhere
      ? await this.prisma.session.findFirst({
          where: ownWhere,
          orderBy: { createdAt: 'desc' },
          select: sessionSelect,
        })
      : null;
    if (own) {
      return this.resolveSessionToCaller(ctx, own, rawSelf);
    }

    // ② 任务关闭后会话 workerId 被 reset 清空：adopt 该成员唯一未绑定会话
    //    （teamMemberId 全局唯一，按 selfInstanceId 精确匹配且必须唯一，不碰他人会话）。
    const orphanWhere = isMemberId
      ? memberSeatIds.length > 0
        ? { teamMemberId: { in: memberSeatIds }, workerId: null }
        : null
      : { teamMemberId: rawSelf, workerId: null };
    const orphans = orphanWhere
      ? await this.prisma.session.findMany({
          where: orphanWhere,
          select: sessionSelect,
          take: 2,
        })
      : [];
    if (orphans.length !== 1) {
      throw new ForbiddenException({
        code: isMemberId
          ? PLATFORM_MCP_ERRORS.FORBIDDEN
          : PLATFORM_MCP_ERRORS.TOOL_NOT_PERMITTED,
        message:
          `无法从显式 selfInstanceId（${rawSelf}）唯一确定调用上下文：` +
          `该 worker 上既无该成员的绑定会话，也无唯一可 adopt 的未绑定会话，` +
          `按 fail-closed 策略拒绝调用。请显式传 taskId/teamId 后重试。`,
      });
    }
    const adopted = orphans[0];
    await this.prisma.session.updateMany({
      where: orphanWhere,
      data: { workerId: ctx.workerId },
    });
    this.logger.log(
      `[mcp] adopt 未绑定会话(双空+selfInstanceId) member=${rawSelf} worker=${ctx.workerId}`,
    );
    return this.resolveSessionToCaller(ctx, adopted, rawSelf);
  }

  /**
   * 会话行 → 调用方身份（precedence：taskId > teamId > teamMemberId > fail-closed 403）。
   * `resolveSessionFallback` 的两条会话来源（自有会话 / 最近会话回退）共用本段，
   * 保证同一套 anti-impersonation 与 fail-closed 语义。
   */
  private async resolveSessionToCaller(
    ctx: PlatformMcpContext,
    session:
      | {
          taskId: string | null;
          teamId: string | null;
          teamMemberId: string | null;
          agentId: string | null;
        }
      | null
      | undefined,
    selfInstanceId?: string,
  ): Promise<{ callerId: string; taskId?: string; teamId?: string }> {
    if (session?.taskId) {
      const callerId = await this.assertWorkerTask(
        ctx,
        session.taskId,
        selfInstanceId,
      );
      return { callerId, taskId: session.taskId };
    }
    if (session?.teamId) {
      const { memberId } = await this.assertWorkerTeam(
        ctx,
        session.teamId,
        selfInstanceId,
      );
      return { callerId: memberId, teamId: session.teamId };
    }
    if (session?.teamMemberId) {
      if (
        selfInstanceId !== undefined &&
        selfInstanceId !== session.teamMemberId
      ) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: `selfInstanceId 与该 worker 最近会话成员（${session.teamMemberId}）不一致，禁止冒充`,
        });
      }
      return { callerId: session.teamMemberId };
    }
    throw new ForbiddenException({
      code: PLATFORM_MCP_ERRORS.TOOL_NOT_PERMITTED,
      message:
        '无法解析调用方身份（该 worker 无任务/团队会话或会话未绑定成员），按 fail-closed 策略拒绝调用',
    });
  }

  /**
   * 未绑定会话 adopt 兜底（任务关闭后 reset 清空 workerId 的场景）：
   * 仅匹配 workerId=null 的会话，且 teamId[+selfInstanceId] 维度下必须唯一，
   * 避免多成员 team 里误领他人会话；只回填 workerId，不碰 instanceRef，
   * 下次分派仍走“创建全新 opencode 会话”分支。已绑定（workerId 非空）
   * 的会话绝不 adopt，防止冒充。
   */
  private async adoptOrphanedSession(
    ctx: PlatformMcpContext,
    args: { teamId: string; selfInstanceId?: string },
  ): Promise<{
    id: string;
    agentId: string;
    teamMemberId: string | null;
  } | null> {
    if (!ctx.workerId) return null;
    const candidates = await this.prisma.session.findMany({
      where: {
        teamId: args.teamId,
        workerId: null,
        ...(args.selfInstanceId !== undefined
          ? { teamMemberId: args.selfInstanceId }
          : {}),
      },
      select: { id: true, agentId: true, teamMemberId: true },
      take: 2,
    });
    if (candidates.length !== 1) return null;
    const candidate = candidates[0];
    await this.prisma.session.update({
      where: { id: candidate.id },
      data: { workerId: ctx.workerId },
    });
    this.logger.log(
      `[mcp] adopt 未绑定会话 team=${args.teamId} session=${candidate.id} member=${candidate.teamMemberId ?? '-'} worker=${ctx.workerId}`,
    );
    return candidate;
  }

  /**
   * 团队维度归属校验（team-free-chat）：该 worker 是否有该 teamId 的团队会话。
   * 团队模式 selfInstanceId 即团队成员 id（session.teamMemberId）；无会话或成员
   * 不一致 → 403（与 assertWorkerTask 同风格，维度内精确匹配，维度间无回退）。
   */
  /**
   * 按**会话 id** 反查调用方成员（2026-11-17，`selfSessionId` 的解析器）。
   *
   * 为什么需要它：MCP 请求头由 worker 在**写配置时**注入（`x-worker-id`），那一刻还
   * 没有会话上下文，且 opencode 上游不向 MCP 透传 session id
   * （opencode#6279 / #45997 均为未实现 feature request）⇒ 会话身份只能由调用方带入。
   *
   * 接受两种 id：
   * - `s_xxx`（平台 Session 主键）→ 直接 `sessions.id`；
   * - `ses_xxx`（opencode 会话 id）→ 走 `sessions.instance_ref` 反查。
   *
   * **首次新会话**（会话已建但未绑成员）：调用方同时传 `selfInstanceId`（mbr_）时，
   * 就地完成绑定（写 `member_id`；`member_key` 唯一，仅当未被其它会话占用时写）。
   *
   * @returns null = 平台不存在该会话；memberId=null = 会话存在但未绑成员且无法绑定。
   */
  async resolveMemberBySession(
    sessionRef: string,
    opts?: { bindMemberId?: string },
  ): Promise<{
    sessionId: string;
    memberId: string | null;
    bound: boolean;
  } | null> {
    const ref = (sessionRef ?? '').trim();
    if (!ref) return null;
    const session = await (this.prisma as any).session.findFirst({
      where: ref.startsWith('ses_') ? { instanceRef: ref } : { id: ref },
      select: { id: true, memberId: true, teamMemberId: true },
    });
    if (!session) return null;

    let memberId = (session.memberId ?? null) as string | null;
    if (!memberId && session.teamMemberId) {
      // `member_key` 可能为 NULL（历史数据），但席位行的 member_id 恒有值。
      const seat = await (this.prisma as any).teamMember.findUnique({
        where: { id: session.teamMemberId },
        select: { memberId: true },
      });
      memberId = (seat?.memberId ?? null) as string | null;
    }
    if (memberId) {
      return { sessionId: session.id, memberId, bound: false };
    }

    // 未绑成员：仅在调用方显式给了成员 id 时绑定（首次会话路径）。
    const bind = (opts?.bindMemberId ?? '').trim();
    if (!bind.startsWith('mbr_')) {
      return { sessionId: session.id, memberId: null, bound: false };
    }
    const member = await (this.prisma as any).member.findUnique({
      where: { id: bind },
      select: { id: true },
    });
    if (!member) {
      throw new BadRequestException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `无法绑定会话 ${session.id}：成员 ${bind} 不存在`,
      });
    }
    // member_key 唯一（一个成员只允许一条全局会话持有）；被占用时只写 member_id。
    const holder = await (this.prisma as any).session.findUnique({
      where: { memberKey: bind },
      select: { id: true },
    });
    await (this.prisma as any).session.update({
      where: { id: session.id },
      data: {
        memberId: bind,
        ...(holder && holder.id !== session.id ? {} : { memberKey: bind }),
      },
    });
    this.logger.log(
      `[mcp] 会话 ${session.id} 首次绑定成员 ${bind}（selfSessionId 推断）`,
    );
    return { sessionId: session.id, memberId: bind, bound: true };
  }

  /**
   * 解析「调用方在目标团队的席位」—— MCP 工具身份的唯一入口（2026-11-17）。
   *
   * 对外身份从「席位 id（tmm_）」上移到「**平台成员 id（mbr_）**」：成员与群聊解耦后
   * 成员是平台唯一主体，跨群调用不该让模型记每个群的 tmm_。三种入参：
   *
   * | 入参 | 解析 |
   * |---|---|
   * | `tmm_xxx` | 校验该席位属于目标团队（**兼容老调用**） |
   * | `mbr_xxx` | 用「成员 + 目标团队」查唯一席位（依赖 uk_team_members_member_team） |
   * | **省略** | worker 最近会话 → 席位 → `team_members.member_id` → 目标团队席位 |
   *
   * 为什么省略时必须走 `team_member_id → team_members.member_id` 这一跳：
   * `sessions.member_key` 可能为 NULL（线上 s_…0057 就是），而席位行的 member_id 恒有值。
   *
   * 判定不出来**一律报错**（不猜）：worker 无会话 / 会话无法唯一（多成员并发）/
   * 席位未绑成员 / 成员不属于目标团队 —— 四种情况都给出可操作的提示。
   */
  private async resolveCallerSeat(
    ctx: PlatformMcpContext,
    teamId: string,
    selfInstanceId?: string,
  ): Promise<{ seatId: string; memberId: string }> {
    const raw = (selfInstanceId ?? '').trim();
    const repo = (this.prisma as any).teamMember;

    // A. 显式席位（tmm_）：兼容老调用，必须属于该团队。
    if (raw.startsWith('tmm_')) {
      const seat = await repo.findFirst({
        where: { id: raw, teamId },
        select: { id: true, memberId: true },
      });
      if (!seat) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: `席位 ${raw} 不属于团队 ${teamId}（跨团队冒充已被拒绝）`,
        });
      }
      return { seatId: seat.id, memberId: seat.memberId ?? seat.id };
    }

    // B. 显式成员（mbr_）：用「成员 + 目标团队」定位唯一席位。
    if (raw.startsWith('mbr_')) {
      const seat = await repo.findFirst({
        where: { memberId: raw, teamId },
        select: { id: true, memberId: true },
      });
      if (!seat) {
        throw new ForbiddenException({
          code: PLATFORM_MCP_ERRORS.FORBIDDEN,
          message: `成员 ${raw} 不属于团队 ${teamId}（请确认该成员已加入该团队）`,
        });
      }
      return { seatId: seat.id, memberId: raw };
    }

    // C. 省略：按 worker 的会话推断「我是谁」，再映射到目标团队的席位。
    //    多会话必须报错——同一 worker 上可能有多个成员的会话在跑，猜哪个都是错。
    const readSessions = (where: Record<string, unknown>) =>
      (this.prisma as any).session.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: { id: true, teamMemberId: true },
      }) as Promise<Array<{ id: string; teamMemberId: string | null }>>;
    /**
     * 先按**目标团队**筛会话（2026-11-17 回归修复）。
     *
     * 旧实现是 `findFirst({ teamId, workerId })` —— 天然带团队约束；改成「按 worker 取全部
     * 会话」后，同机多成员时即便**只有一条属于目标团队**也会被判成歧义，等于把原本能用的
     * 调用变成 403。这里保留团队优先：团队内有唯一会话就用它；团队内没有才回退到
     * worker 全部会话（支撑「成员在别群有会话、往本群发」的跨群场景）。
     */
    const teamScoped = await readSessions({ workerId: ctx.workerId, teamId });
    const sessions =
      teamScoped.length > 0
        ? teamScoped
        : await readSessions({ workerId: ctx.workerId });
    if (sessions.length === 0) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message:
          `无法判定调用身份：worker ${ctx.workerId} 上没有任何会话记录。` +
          '请显式传 selfSessionId（你的会话 id）或 selfInstanceId（平台成员 id，mbr_ 前缀）',
      });
    }
    if (sessions.length > 1) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message:
          `无法判定调用身份：worker ${ctx.workerId} 上存在多个会话` +
          `（${sessions.map((x) => x.teamMemberId ?? x.id).join('/')}），无法确定是哪一位在调用。` +
          '请显式传 selfSessionId（你自己的会话 id，最精确）或 selfInstanceId（平台成员 id，mbr_ 前缀）',
      });
    }
    const selfSeatId = sessions[0].teamMemberId;
    if (!selfSeatId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message:
          `无法判定调用身份：worker 上的会话 ${sessions[0].id} 未绑定团队成员席位。` +
          '请显式传 selfInstanceId（平台成员 id，mbr_ 前缀），平台会把它绑定到该会话',
      });
    }
    const selfSeat = await repo.findUnique({
      where: { id: selfSeatId },
      select: { memberId: true },
    });
    if (!selfSeat?.memberId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message:
          `无法判定调用身份：你的席位 ${selfSeatId} 未绑定平台成员（成员库需先绑定成员）。` +
          '请显式传 selfInstanceId（mbr_ 前缀）',
      });
    }
    const target = await repo.findFirst({
      where: { memberId: selfSeat.memberId, teamId },
      select: { id: true },
    });
    if (!target) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `成员 ${selfSeat.memberId} 不属于团队 ${teamId}（无法在该团队发言）`,
      });
    }
    return { seatId: target.id, memberId: selfSeat.memberId };
  }

  private async assertWorkerTeam(
    ctx: PlatformMcpContext,
    teamId: string,
    selfInstanceId?: string,
  ): Promise<{ memberId: string; sessionId: string }> {
    if (!ctx.workerId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.MISSING_WORKER_ID,
        message: '缺少 x-worker-id header',
      });
    }
    /**
     * 归属校验（2026-11-17 支持成员级身份）：
     *
     * - 显式 `tmm_`（席位）→ 走**既有** session 校验路径（历史调用行为逐字节不变）；
     * - 显式 `mbr_`（平台成员）或**省略** → `resolveCallerSeat` 解析到目标团队席位。
     *
     * 返回的 `memberId` 是**席位 id**（tmm_）：调用方拿它作 `senderInstanceId` 落库，
     * 消息归属仍精确到「该成员在该群的身份」；对外语义则是平台成员 id。
     */
    if (!selfInstanceId || !selfInstanceId.startsWith('tmm_')) {
      const { seatId } = await this.resolveCallerSeat(
        ctx,
        teamId,
        selfInstanceId,
      );
      return { memberId: seatId, sessionId: '' };
    }
    // ── 以下为既有 tmm_ 路径（保持不变）────────────────────────────────────
    let session = await (this.prisma as any).session.findFirst({
      where: { teamId, workerId: ctx.workerId, teamMemberId: selfInstanceId },
      select: { id: true, teamMemberId: true },
    });
    if (!session) {
      const adopted = await this.adoptOrphanedSession(ctx, {
        teamId,
        selfInstanceId,
      });
      if (adopted) {
        session = { id: adopted.id, teamMemberId: adopted.teamMemberId };
      }
    }
    if (!session) {
      /**
       * 跨群放宽（2026-11-17，与 v1.6.17 同口径）：只要 `tmm_` 是**该团队的真实席位**
       * 就放行，不再要求本 worker 上有该团队的会话。
       *
       * 否则「成员在自己所属的其它群」永远发不了消息（该群没有他的 worker 会话），
       * 线上表现为 403「不是这个群的会话成员」，而它明明是成员。
       */
      const seat = await (this.prisma as any).teamMember.findFirst({
        where: { id: selfInstanceId, teamId },
        select: { id: true },
      });
      if (seat) {
        return { memberId: selfInstanceId, sessionId: '' };
      }
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message:
          `selfInstanceId（${selfInstanceId}）不是该团队（${teamId}）的会话成员，禁止冒充。` +
          '跨群调用请传平台成员 id（mbr_ 前缀）或省略 selfInstanceId。',
      });
    }
    if (!session.teamMemberId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: '该团队会话未绑定团队成员，禁止访问',
      });
    }
    // 防冒充（与 assertWorkerTask 同口径）：会话所属席位必须就是声明的席位。
    if (session.teamMemberId !== selfInstanceId) {
      throw new ForbiddenException({
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        message: `selfInstanceId 与团队会话成员（${session.teamMemberId}）不一致，禁止冒充`,
      });
    }
    return { memberId: session.teamMemberId, sessionId: session.id };
  }

  /**
   * 按**指定频道**找活跃的企微入站消息（含内存流）。
   *
   * 2026-11-13 抽出：入站消息既可以落在团队群聊（渠道绑团队），也可以落在
   * **成员的私聊频道**（渠道绑成员）。此前只查群聊，导致成员私聊场景里
   * 「带 replyToUser 精确回复」永远定位不到入站消息而中止——
   * 同一句回复去掉 replyToUser 反而能发（靠 pending/兜底），非常反直觉。
   */
  private async findActiveExternalMessageInChannel(
    channelId: string,
    adapter: unknown,
    targetUser?: string | null,
  ): Promise<
    (WecomExternalMessage & { readonly stream: WecomStreamInfo }) | null
  > {
    try {
      const getStream = getWecomStreamReader(adapter);
      if (!getStream) return null;
      const baseWhere = {
        channelId,
        senderType: SENDER_TYPE.external,
      };
      const pick = async (
        where: Record<string, unknown>,
        take: number,
        streamMatches?: (stream: WecomStreamInfo) => boolean,
      ): Promise<
        (WecomExternalMessage & { readonly stream: WecomStreamInfo }) | null
      > => {
        const candidates = (await (this.prisma as any).message.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take,
          select: { id: true, content: true, createdAt: true },
        })) as WecomExternalMessage[];
        const now = Date.now();
        for (const candidate of candidates) {
          if (!candidate.createdAt) continue;
          const ageMs = now - candidate.createdAt.getTime();
          if (ageMs < 0 || ageMs > WECOM_OPERATOR_TTL_MS) continue;
          const stream = getStream(candidate.id);
          if (!stream) continue;
          if (streamMatches && !streamMatches(stream)) continue;
          return { ...candidate, stream };
        }
        return null;
      };
      if (targetUser) {
        // 精确回复：先按落库 senderId（= 入站展示名/userid）过滤，命中不到再按
        // 活跃流内身份兜底，兼容调用方以 userid 而非展示名传参。
        const exact = await pick({ ...baseWhere, senderId: targetUser }, 50);
        if (exact) return exact;
        return await pick(
          baseWhere,
          50,
          (stream) =>
            stream.fromUserId === targetUser ||
            stream.fromUserName === targetUser,
        );
      }
      return await pick(baseWhere, 20);
    } catch {
      return null;
    }
  }

  /** 团队群聊里的活跃企微入站消息（渠道绑团队时的既有路径）。 */
  private async findActiveTeamExternalMessage(
    teamId: string,
    adapter: unknown,
    targetUser?: string | null,
  ): Promise<
    (WecomExternalMessage & { readonly stream: WecomStreamInfo }) | null
  > {
    const groupChannel = await this.findTeamGroupChannel(teamId);
    if (!groupChannel) return null;
    return this.findActiveExternalMessageInChannel(
      groupChannel.id,
      adapter,
      targetUser,
    );
  }

  /**
   * 成员私聊里的活跃企微入站消息（渠道绑成员时的路径）。
   *
   * 成员的 DM 是全局一条（memberId + private），入站消息由
   * message-inbound.service 的成员定向分支写进去。
   */
  private async findActiveMemberDmExternalMessage(
    memberId: string,
    adapter: unknown,
    targetUser?: string | null,
  ): Promise<
    (WecomExternalMessage & { readonly stream: WecomStreamInfo }) | null
  > {
    try {
      const dm = await (this.prisma as any).chatChannel.findFirst({
        where: { memberId, type: 'private' },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (!dm) return null;
      return this.findActiveExternalMessageInChannel(
        dm.id,
        adapter,
        targetUser,
      );
    } catch {
      return null;
    }
  }

  /**
   * 出站锚点匹配的身份展开：replyToUser 可能是展示名，也可能是企微 userid，
   * 而消息行的 senderId 只存展示名、稳定身份在 externalUserId（eu_ 目录指针）。
   * 这里把 label 解析成可匹配的目录 id 集合；查不到/读错返回空（调用方回退
   * senderId 精确匹配，行为不劣化）。
   */
  private async externalUserIdsByLabel(label: string): Promise<string[]> {
    try {
      const rows = await (this.prisma as any).externalUser.findMany({
        where: {
          OR: [
            { name: label },
            { displayName: label },
            { externalId: label },
            { externalId: `id:${label}` },
            { externalId: `name:${label}` },
          ],
        },
        select: { id: true },
        take: 5,
      });
      return (rows as Array<{ id: string }>).map((r) => r.id);
    } catch {
      return [];
    }
  }

  /**
   * 出站会话锚点（成员私聊版）：该成员 DM 频道最近一条外部消息的 chatid。
   *
   * 渠道绑成员时入站消息落在成员 DM（`memberId + private`），chatid 也持久化
   * 在那条消息上；团队群聊里查不到，所以这里单独按 DM 频道查。
   */
  private async latestMemberDmExternalChatId(
    memberId: string,
    targetUser?: string | null,
  ): Promise<string | null> {
    try {
      const dm = await (this.prisma as any).chatChannel.findFirst({
        where: { memberId, type: 'private' },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (!dm) return null;
      const euIds = targetUser
        ? await this.externalUserIdsByLabel(targetUser)
        : [];
      const rows = (await (this.prisma as any).message.findMany({
        where: {
          channelId: dm.id,
          senderType: SENDER_TYPE.external,
          createdAt: {
            gte: new Date(Date.now() - WECOM_CHAT_ANCHOR_TTL_MS),
          },
          externalChatId: { not: null },
          ...(targetUser
            ? {
                OR: [
                  { senderId: targetUser },
                  ...(euIds.length ? [{ externalUserId: { in: euIds } }] : []),
                ],
              }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { externalChatId: true },
      })) as Array<{ externalChatId: string | null }>;
      const chatId = rows[0]?.externalChatId ?? null;
      if (chatId) {
        this.logger.log(
          `wecom_reply chatid 锚点回退（成员DM）memberId=${memberId} chatId=${chatId}${targetUser ? ` replyToUser=${targetUser}` : ''}`,
        );
      }
      return chatId;
    } catch {
      return null;
    }
  }

  /**
   * 出站会话锚点：该团队企微频道最近一条外部消息持久化的 chatid。
   * 仅在内存流取不到时使用（窗口见 WECOM_CHAT_ANCHOR_TTL_MS）。缺值/异常一律
   * null，调用方回退渠道级 lastChatid（既有行为，不劣化）。
   */
  private async latestExternalChatId(
    teamId: string,
    targetUser?: string | null,
  ): Promise<string | null> {
    try {
      const groupChannel = await this.findTeamGroupChannel(teamId);
      if (!groupChannel) return null;
      const euIds = targetUser
        ? await this.externalUserIdsByLabel(targetUser)
        : [];
      const rows = (await (this.prisma as any).message.findMany({
        where: {
          channelId: groupChannel.id,
          senderType: SENDER_TYPE.external,
          createdAt: { gte: new Date(Date.now() - WECOM_CHAT_ANCHOR_TTL_MS) },
          externalChatId: { not: null },
          ...(targetUser
            ? {
                OR: [
                  { senderId: targetUser },
                  ...(euIds.length ? [{ externalUserId: { in: euIds } }] : []),
                ],
              }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { externalChatId: true },
      })) as Array<{ externalChatId: string | null }>;
      const chatId = rows[0]?.externalChatId ?? null;
      if (chatId) {
        this.logger.log(
          `wecom_reply chatid 锚点回退 teamId=${teamId} chatId=${chatId}${targetUser ? ` replyToUser=${targetUser}` : ''}（内存流不可用）`,
        );
      }
      return chatId;
    } catch {
      return null;
    }
  }

  /**
   * 落库 senderId（agent id，角色渲染）解析：从团队成员行取模板 agent id。
   * 成员行缺失（回退，instanceId 本身可能是 agent id）→ 原样返回。
   */
  private async resolveSenderAgentId(
    _taskId: string,
    instanceId: string,
  ): Promise<string> {
    const member = await this.prisma.teamMember.findUnique({
      where: { id: instanceId },
      select: { agentId: true },
    });
    return member?.agentId ?? instanceId;
  }

  private async findGroupChannelForTask(
    taskId: string,
  ): Promise<{ id: string } | null> {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    const teamId = (task as any)?.teamId ?? null;
    if (!teamId) return null;
    return this.prisma.chatChannel.findFirst({
      where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
      select: { id: true },
    });
  }

  /** 团队维度群聊频道（一团队一群 team_group；团队会话无任务锚点，不回退任务维度）。 */
  private async findTeamGroupChannel(
    teamId: string,
  ): Promise<{ id: string } | null> {
    return this.prisma.chatChannel.findFirst({
      where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
      select: { id: true },
    });
  }

  /** 团队维度建群兜底（存在即用，P2002 竞态重查；team_group_key 为生成列，禁止显式写入）。 */
  private async ensureTeamGroupChannelByTeam(
    teamId: string,
  ): Promise<{ id: string }> {
    const found = await this.findTeamGroupChannel(teamId);
    if (found) return found;
    try {
      const created = await this.prisma.chatChannel.create({
        data: {
          id: await this.idGen.nextId('c'),
          type: CHANNEL_TYPE.team_group,
          teamId,
          taskId: null,
        } as any,
        select: { id: true },
      });
      return created;
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        const raced = await this.findTeamGroupChannel(teamId);
        if (raced) return raced;
      }
      throw err;
    }
  }

  /** 团队维度 senderId 解析：从团队成员行取模板 agent id；成员行缺失 → 原样返回。 */
  private async resolveTeamSenderAgentId(
    teamId: string,
    memberId: string,
  ): Promise<string> {
    const m = await this.prisma.teamMember.findFirst({
      where: { id: memberId, teamId },
      select: { agentId: true },
    });
    return m?.agentId ?? memberId;
  }

  /**
   * 团队维度 @ 解析（对齐 parseGroupPostMentions 的实例别名前缀匹配，匹配源为团队成员）。
   * 用户 @ 展开保持任务域（需任务所属项目成员），团队维度仅做实例 @ 落库。
   */
  private async parseTeamPostMentions(
    teamId: string,
    content: string,
  ): Promise<{
    mentions: Array<{
      type: 'agent';
      instanceId: string;
      agentId: string;
      name: string;
    }> | null;
    mentionedInstances: string[];
  }> {
    if (!content || !content.includes('@')) {
      return { mentions: null, mentionedInstances: [] };
    }
    const teamRows = await this.prisma.teamMember.findMany({
      where: { teamId },
      select: {
        id: true,
        agentId: true,
        alias: true,
        agent: { select: { name: true } },
      },
    });
    const mentionedInstances: string[] = [];
    const mentions: Array<{
      type: 'agent';
      instanceId: string;
      agentId: string;
      name: string;
    }> = [];
    for (const row of teamRows) {
      const name = row.alias ?? row.agent.name;
      if (!name) continue;
      const atName = `@${name}`;
      const idx = content.indexOf(atName);
      const hit =
        idx >= 0 &&
        (idx + atName.length >= content.length ||
          /[\s,，。；;:：!！?？]/.test(content[idx + atName.length] ?? ''));
      if (!hit) continue;
      if (!mentionedInstances.includes(row.id)) {
        mentionedInstances.push(row.id);
        mentions.push({
          type: 'agent',
          instanceId: row.id,
          agentId: row.agentId,
          name,
        });
      }
    }
    if (content.includes('@all')) {
      (mentions as unknown as Array<{ type: string }>).push({
        type: 'all',
      } as unknown as {
        type: 'agent';
        instanceId: string;
        agentId: string;
        name: string;
      });
    }
    return {
      mentions: mentions.length > 0 ? mentions : null,
      mentionedInstances,
    };
  }

  private async ensureTeamGroupChannel(
    taskId: string,
  ): Promise<{ id: string }> {
    const found = await this.findGroupChannelForTask(taskId);
    if (found) return found;
    try {
      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      const teamId: string | null = (task as any)?.teamId ?? null;
      if (teamId) {
        const existing = await this.prisma.chatChannel.findFirst({
          where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
          select: { id: true },
        });
        if (existing) return existing;
        try {
          const created = await this.prisma.chatChannel.create({
            data: {
              id: await this.idGen.nextId('c'),
              type: CHANNEL_TYPE.team_group,
              teamId,
              taskId: null,
            } as any,
            select: { id: true },
          });
          return created;
        } catch (err: any) {
          if (err?.code === 'P2002') {
            const raced = await this.prisma.chatChannel.findFirst({
              where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
              select: { id: true },
            });
            if (raced) return raced;
          }
          throw err;
        }
      }
    } catch {}
    throw new NotFoundException({
      code: PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
      message: '任务群聊频道不存在',
    });
  }

  private normalizeLimit(limit?: number): number {
    const l = Number(limit ?? CHAT_HISTORY_DEFAULT_LIMIT);
    if (!Number.isFinite(l)) return CHAT_HISTORY_DEFAULT_LIMIT;
    return Math.min(Math.max(Math.floor(l), 1), CHAT_HISTORY_MAX_LIMIT);
  }

  /** memory_list limit 归一：缺省 20，收敛 1~50（与 memoryListSchema 对齐）。 */
  private normalizeMemoryLimit(limit?: number): number {
    const l = Number(limit ?? 20);
    if (!Number.isFinite(l)) return 20;
    return Math.min(Math.max(Math.floor(l), 1), 50);
  }

  /** memory_list tags 内存过滤（Json 列无 prisma contains 支持）：须包含全部查询标签。 */
  private filterMemoryByTags<T extends { tags: Prisma.JsonValue | null }>(
    rows: T[],
    tags?: string[],
  ): T[] {
    if (!tags || tags.length === 0) return rows;
    return rows.filter((row) => {
      const rowTags = Array.isArray(row.tags) ? (row.tags as string[]) : [];
      return tags.every((t) => rowTags.includes(t));
    });
  }

  /**
   * chat_history 行映射：text 从 content Json 提取；附件经 message-attachments helper
   * 归一化（新列优先、旧三字段回退单元素），输出新数组 attachments（恒为数组）+
   * 旧三字段（= 首个附件投影，旧 MCP 消费者兼容）。
   */
  private toChatHistoryItem(row: {
    id: string;
    senderType: string;
    senderId: string | null;
    senderInstanceId: string | null;
    content: Prisma.JsonValue;
    attachments?: Prisma.JsonValue | null;
    attachmentUrl: string | null;
    attachmentName: string | null;
    attachmentType: string | null;
    createdAt: Date;
  }): ChatHistoryItem {
    const content = (row.content ?? {}) as { text?: unknown };
    const attachments = normalizeMessageAttachments(row);
    const legacy = legacyAttachmentFields(attachments);
    return {
      id: row.id,
      senderType: row.senderType,
      senderId: row.senderId,
      text: typeof content.text === 'string' ? content.text : '',
      attachments,
      attachmentUrl: legacy.attachmentUrl ?? null,
      attachmentName: legacy.attachmentName ?? null,
      attachmentType: legacy.attachmentType ?? null,
      senderInstanceId: row.senderInstanceId ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /** ArtifactVersion 工具视图：doc/file（filePath 非空）附 fileUrl/fileName/fileExt（FILE-02）。 */
  private toArtifactVersionDto(v: {
    id: string;
    artifactId: string;
    version: number;
    contentRef: string;
    filePath: string | null;
    sha256: string | null;
    acceptedFlag: boolean;
    authorAgentId: string | null;
    changeNote: string | null;
    createdAt: Date;
  }) {
    const dto = {
      id: v.id,
      artifactId: v.artifactId,
      version: v.version,
      contentRef: v.contentRef,
      filePath: v.filePath,
      sha256: v.sha256,
      acceptedFlag: v.acceptedFlag,
      authorAgentId: v.authorAgentId,
      changeNote: v.changeNote,
      createdAt: v.createdAt.toISOString(),
    };
    if (v.filePath) {
      const fileUrl = FileStorageService.normalizeFileRef(v.contentRef);
      const meta = FileStorageService.describeFileRef(fileUrl);
      return { ...dto, fileUrl, fileName: meta.name, fileExt: meta.ext };
    }
    return dto;
  }

  /**
   * 消息 DTO（对齐 ChatService.toMessageDto）：content/mentions 透传 Json；createdAt ISO8601。
   * 附件输出新数组 `attachments`（helper 归一化：新列优先、旧三字段回退单元素；无附件为 []）
   * + 旧三字段保留（= 首个附件投影）。group_post 等单附件写入路径不变，广播仍能带出新数组。
   */
  private toMessageDto(row: {
    id: string;
    channelId: string;
    senderType: string;
    senderId: string | null;
    senderInstanceId: string | null;
    content: Prisma.JsonValue;
    mentions: Prisma.JsonValue | null;
    attachments?: Prisma.JsonValue | null;
    attachmentUrl: string | null;
    attachmentName: string | null;
    attachmentType: string | null;
    status: string;
    createdAt: Date;
  }) {
    const attachments = normalizeMessageAttachments(row);
    const legacy = legacyAttachmentFields(attachments);
    return {
      id: row.id,
      channelId: row.channelId,
      senderType: row.senderType,
      senderId: row.senderId,
      senderInstanceId: row.senderInstanceId ?? null,
      content: row.content,
      mentions: row.mentions ?? [],
      attachments,
      attachmentUrl: legacy.attachmentUrl ?? null,
      attachmentName: legacy.attachmentName ?? null,
      attachmentType: legacy.attachmentType ?? null,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * group_post fileRef → 附件三字段（复用 worker-dispatcher 的归档映射逻辑，计划 1.3）：
   * 1. **先查归档表**（行为不变）：查该 taskId 已归档产出物版本（filePath 非空），
   *    contentRef 归一化（normalizeFileRef）与 fileRef 归一化后相等即命中 →
   *    挂 attachmentUrl（归一化 fileUrl）+ 派生 name/ext。
   * 2. **未命中 → FR-41 从 worker 拉取归档**：控制面经 WorkerClient.fetchFile 从 worker
   *    工作区拉取文件内容（MCP group_post 直发时 agent 只传 worker 容器路径，文件内容
   *    从未上送 server）→ 落盘 uploads 生成可访问 URL → 尽力写 artifactVersion 归档 →
   *    挂附件三字段。拉取失败（404/网络/超时/worker 不存在）→ undefined（不带附件
   *    不报错，不阻断 group_post 主流程），记 warn 日志。
   */
  private async resolveAttachment(
    ctx: PlatformMcpContext,
    taskId: string,
    fileRef: string,
  ): Promise<GroupPostAttachment | undefined> {
    // agent 直接引用已归档产出物编号（art_xxx）时按产出物解析：
    // 还原真实文件名并带 artifactId/taskId，避免拿 art_ 编号当附件名。
    if (fileRef.startsWith('art_')) {
      const artifactId = fileRef.split('@')[0].split('/')[0].split('?')[0];
      const artifact = await this.prisma.artifact.findUnique({
        where: { id: artifactId },
        select: { id: true, title: true, taskId: true },
      });
      if (artifact && artifact.taskId === taskId) {
        const version = await this.prisma.artifactVersion.findFirst({
          where: { artifactId },
          orderBy: { version: 'desc' },
          select: { contentRef: true },
        });
        if (version?.contentRef) {
          const url = FileStorageService.normalizeFileRef(version.contentRef);
          const meta = this.artifactAttachmentName(
            artifact.title,
            version.contentRef,
          );
          return {
            attachmentUrl: url,
            attachmentName: meta.name,
            attachmentType: meta.ext,
            artifactId: artifact.id,
            taskId,
          };
        }
      }
    }
    const target = FileStorageService.normalizeFileRef(fileRef);
    const versions = await this.prisma.artifactVersion.findMany({
      where: { artifact: { taskId }, filePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { contentRef: true, filePath: true, artifactId: true },
    });
    const hit = versions.find(
      (v) =>
        FileStorageService.normalizeFileRef(v.contentRef) === target ||
        (v.filePath !== null &&
          FileStorageService.normalizeFileRef(v.filePath) === target),
    );
    if (hit) {
      const url = FileStorageService.normalizeFileRef(hit.contentRef);
      const meta = FileStorageService.describeFileRef(url);
      return {
        attachmentUrl: url,
        attachmentName: meta.name,
        attachmentType: meta.ext,
        // 让前端能跳到完整文档站（与右侧附件清单一致）
        artifactId: hit.artifactId,
        taskId,
      };
    }
    return this.fetchAndArchiveAttachment(ctx, taskId, fileRef);
  }

  /** 产出物附件展示名：优先归档落盘时的真实文件名；纯 UUID 旧文件回退「标题.扩展名」。 */
  private artifactAttachmentName(
    title: string | null | undefined,
    contentRef: string,
  ): { name: string; ext: string } {
    const url = FileStorageService.normalizeFileRef(contentRef);
    const meta = FileStorageService.describeFileRef(url);
    const uuidOnly =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[a-z0-9]+)?$/i;
    if (meta.name && !uuidOnly.test(meta.name)) {
      return {
        name: meta.name,
        ext: meta.ext || FileStorageService.extractExtension(meta.name) || '',
      };
    }
    const base = (title ?? '').trim();
    const ext = (
      meta.ext ||
      FileStorageService.extractExtension(meta.name) ||
      ''
    ).trim();
    if (base) {
      const name =
        ext && !base.toLowerCase().endsWith(`.${ext.toLowerCase()}`)
          ? `${base}.${ext}`
          : base;
      return {
        name,
        ext: ext || FileStorageService.extractExtension(name) || '',
      };
    }
    return { name: meta.name || 'attachment', ext };
  }

  /**
   * FR-41：归档未命中 → 从 worker 工作区拉取文件内容 → 落盘 uploads → 归档。
   * 任一环节失败（worker 不存在/fetchFile 抛错/落盘失败）→ undefined + warn 日志，
   * 绝不向上抛（不阻断 group_post 落库主流程）。归档写 DB 失败仅 warn（附件照常挂载）。
   */
  private async fetchAndArchiveAttachment(
    ctx: PlatformMcpContext,
    taskId: string,
    fileRef: string,
  ): Promise<GroupPostAttachment | undefined> {
    if (!ctx.workerId) {
      return undefined;
    }
    try {
      const workerRow = await this.prisma.worker.findUnique({
        where: { id: ctx.workerId },
        select: { capabilities: true },
      });
      if (!workerRow) {
        this.logger.warn(
          `group_post fileRef 拉取：worker ${ctx.workerId} 不存在（不带附件）: ${fileRef}`,
        );
        return undefined;
      }
      const buffer = await this.fetchWorkerFileFirstAvailable(
        { id: ctx.workerId, capabilities: workerRow.capabilities },
        this.workerFileCandidates(taskId, fileRef),
      );
      const name = fileRef.split(/[\\/]/).pop() || 'attachment';
      const stored = await FileStorageService.saveBufferFile(buffer, name);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      // 归档成功才有 artifactId；失败仍挂附件（退化成旧行为，前端回退预览页）
      let archivedArtifactId: string | undefined;
      await this.artifactsService
        .archiveFile(taskId, {
          fileRef,
          storedUrl: stored.url,
          storedName: stored.name,
          sha256,
        })
        .then((res) => {
          archivedArtifactId = res.artifactId;
        })
        .catch((err) => {
          this.logger.warn(
            `group_post fileRef 归档写入失败（附件仍挂载）: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      this.logger.log(
        `group_post fileRef 已从 worker 拉取并归档: ${fileRef} -> ${stored.url}`,
      );
      return {
        attachmentUrl: stored.url,
        attachmentName: stored.name,
        attachmentType: stored.ext,
        ...(archivedArtifactId
          ? { artifactId: archivedArtifactId, taskId }
          : {}),
      };
    } catch (err) {
      this.logger.warn(
        `group_post fileRef 从 worker 拉取失败（不带附件）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /**
   * wecom_reply file/image：企微发送成功后，把已读到内存的字节归档到文档站。
   * - 有 taskId（会话回填）→ archiveFile 写产出物表，附件带 artifactId/taskId 可跳文档站
   * - 无 taskId（纯团队会话）→ 仅落盘 uploads 挂附件（降级，与 group_post 归档失败一致）
   * - 任一环节失败仅 warn，不阻断已送达的企微回复与群聊镜像。
   */
  private async archiveWecomMediaAttachment(
    taskId: string | null,
    buffer: Buffer,
    fileRef: string,
    filename: string,
  ): Promise<GroupPostAttachment | undefined> {
    try {
      const name = filename || fileRef.split(/[\\/]/).pop() || 'attachment';
      const stored = await FileStorageService.saveBufferFile(buffer, name);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      let artifactId: string | undefined;
      if (taskId) {
        await this.artifactsService
          .archiveFile(taskId, {
            fileRef,
            storedUrl: stored.url,
            storedName: stored.name,
            sha256,
            title: name,
          })
          .then((res) => {
            artifactId = res.artifactId;
          })
          .catch((err) => {
            this.logger.warn(
              `wecom_reply 文件归档写入失败（附件仍入群）: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
      this.logger.log(
        `wecom_reply 文件附件已挂载: archived=${artifactId ? 'yes' : 'no'} taskId=${taskId ?? 'null'} ${fileRef} -> ${stored.url}`,
      );
      return {
        attachmentUrl: stored.url,
        attachmentName: stored.name,
        attachmentType: stored.ext,
        ...(artifactId && taskId ? { artifactId, taskId } : {}),
      };
    } catch (err) {
      this.logger.warn(
        `wecom_reply 文件归档失败（不影响企微发送）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /**
   * 群聊/镜像消息的附件落库字段：legacy 三字段 + 新 attachments 数组（唯一真相）。
   * 新数组带 artifactId/taskId → 前端可直接跳完整文档站（与右侧附件清单同界面）。
   */
  private attachmentMessageFields(
    attachment?: GroupPostAttachment,
  ): Record<string, unknown> {
    if (!attachment) return {};
    return {
      attachmentUrl: attachment.attachmentUrl,
      attachmentName: attachment.attachmentName,
      attachmentType: attachment.attachmentType,
      attachments: [
        {
          url: attachment.attachmentUrl,
          name: attachment.attachmentName,
          ext: attachment.attachmentType,
          ...(attachment.artifactId
            ? { artifactId: attachment.artifactId, taskId: attachment.taskId }
            : {}),
        },
      ],
    };
  }

  /** read_file 归档路径：从 uploads 读 contentRef 落盘文件；读失败 → 404 业务错误。 */
  private async readFromArchive(
    contentRef: string,
    fileRef: string,
    maxBytes: number,
  ): Promise<ReadFileResult> {
    let buffer: Buffer;
    try {
      buffer = await FileStorageService.readUploadedFile(contentRef);
    } catch (err) {
      this.logger.warn(
        `read_file 归档读取失败: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
        message: '文件已从归档中移除或不可读',
      });
    }
    return this.toReadFileResult(buffer, fileRef, 'archive', maxBytes);
  }

  /**
   * read_file worker 兜底路径：从调用方 worker（ctx.workerId，MCP header 归属标识）
   * 工作区拉取。worker 不存在 → 404；fetchFile 非 2xx/网络错误抛出的
   * WorkerUnavailableException（503）原样上抛（模型可见错误信息，区别于 group_post
   * 的降级不带附件——read_file 语义是读取失败必须让调用方知道）。
   */
  /**
   * 任务工作目录根（与 worker-dispatcher / plan-docs 同源）：env WORK_DIR，缺省
   * DEFAULT_TASK_WORK_DIR。agent 的运行时 CWD = `<根>/tasks/<taskId>`（派发注入的
   * directory），故相对 fileRef 以任务目录为准。
   */
  private taskWorkDirRoot(): string {
    const fromEnv = process.env.WORK_DIR?.trim();
    return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_TASK_WORK_DIR;
  }

  /**
   * fileRef → 候选绝对路径（按优先级）：
   * - 绝对路径 → 原样（唯一候选）；
   * - 相对路径 → `<任务目录>/<ref>`（agent 的 CWD，主用）→ `<根>/<ref>`（agent 常写成
   *   `tasks/<taskId>/...` 的兜底形态）；重复候选去重。
   * 文件是否存在只有 worker 知道，故「按序尝试」由取文件侧用「404 换下一个」实现。
   */
  private workerFileCandidates(taskId: string, fileRef: string): string[] {
    const raw = String(fileRef ?? '').trim();
    if (raw.startsWith('/')) {
      return [raw];
    }
    const root = this.taskWorkDirRoot();
    return [
      ...new Set([`${taskDirOf(root, taskId)}/${raw}`, `${root}/${raw}`]),
    ];
  }

  /**
   * 按候选路径依次向 worker 取文件：仅 404（该路径不存在）换下一个候选；其余失败
   * （401/413/网络/超时）立即上抛——不把「worker 真不可用」伪装成路径问题。
   */
  private async fetchWorkerFileFirstAvailable(
    workerRef: Parameters<WorkerClient['fetchFile']>[0],
    candidates: string[],
  ): Promise<Buffer> {
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        return await this.workerClient.fetchFile(workerRef, candidate);
      } catch (err) {
        lastError = err;
        const status =
          err instanceof WorkerUnavailableException
            ? err.httpStatus
            : undefined;
        if (status !== 404) {
          throw err;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`worker 文件拉取失败：${candidates.join(', ')}`);
  }

  private async fetchFromWorker(
    ctx: PlatformMcpContext,
    taskId: string,
    fileRef: string,
    maxBytes: number,
  ): Promise<ReadFileResult> {
    const workerRow = await this.prisma.worker.findUnique({
      where: { id: ctx.workerId },
      select: { capabilities: true },
    });
    if (!workerRow) {
      throw new NotFoundException({
        code: PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
        message: '执行该任务的 worker 不存在，无法拉取文件',
      });
    }
    const buffer = await this.fetchWorkerFileFirstAvailable(
      { id: ctx.workerId, capabilities: workerRow.capabilities },
      this.workerFileCandidates(taskId, fileRef),
    );
    return this.toReadFileResult(buffer, fileRef, 'worker', maxBytes);
  }

  /** Buffer → ReadFileResult：maxBytes 截断 + fileName 取 fileRef basename + utf8/base64 解码。 */
  private toReadFileResult(
    buffer: Buffer,
    fileRef: string,
    source: 'archive' | 'worker',
    maxBytes: number,
  ): ReadFileResult {
    const truncated = buffer.length > maxBytes;
    const slice = truncated ? buffer.subarray(0, maxBytes) : buffer;
    return {
      content: this.decodeContent(slice),
      fileName: fileRef.split(/[\\/]/).pop() || fileRef,
      fileRef,
      source,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** utf8 解码；含非法字节（出现 U+FFFD 替换字符）→ 判为二进制，回退 base64 前缀标记。 */
  private decodeContent(buffer: Buffer): string {
    const decoded = buffer.toString('utf8');
    if (decoded.includes('\uFFFD')) {
      return `base64:${buffer.toString('base64')}`;
    }
    return decoded;
  }

  /** maxBytes 归一：缺省/非法 → 256KB；收敛上限 1MB（与 tools.ts inputSchema 对齐）。 */
  private normalizeMaxBytes(maxBytes?: number): number {
    const mb = Number(maxBytes ?? READ_FILE_DEFAULT_MAX_BYTES);
    if (!Number.isFinite(mb) || mb <= 0) {
      return READ_FILE_DEFAULT_MAX_BYTES;
    }
    return Math.min(Math.floor(mb), READ_FILE_MAX_BYTES);
  }
}
