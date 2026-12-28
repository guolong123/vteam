"use client";

/**
 * 实时事件 → Query 缓存桥（Phase 2 群聊/看板共享 hook，供 T13 群聊页直接 import）。
 * =============================================
 * 在 useSSE（T5，全站单例连接池）之上分发五类 Phase 2 业务事件（事件名对齐
 * server/src/common/constants/event.constants.ts 点号命名）：
 * - chat.message.new     → 默认追加至 ['channel', <channelId>, 'messages'] 缓存（幂等去重，
 *                          不覆盖已加载历史；无既有缓存时不凭空创建）
 * - task.status.changed  → 默认 invalidateQueries(['tasks'])（看板缓存前缀失效重取）
 * - agent.loading / agent.error → 仅回调（页面按 messageId/agentId 聚合 loading/失败状态）
 * - team.changed         → 仅回调（页面按 taskId 失效频道/团队缓存刷新成员面板）
 * 每个事件同时暴露 onXxx 回调，页面可在默认行为之外自行处理（如滚动到底）。
 *
 * 连接模型：全站共享 useSSE 单例连接（URL 恒 scope=all，按 token 分池，页面切换不重建），
 * 事件在 useSSE 层以连接级游标补拉重放给全部订阅者；本 hook 用 matchesScope 按
 * options.scope 前端过滤后分发（scope 支持逗号分隔多段，如 "channel:c1,task:t1,global"）。
 * 同一事件可能命中多个订阅实例，各页面回调内仍须按 payload.taskId / payload.channelId
 * 二次过滤（不能丢）；补拉重放的消息由 upsertMessage 幂等去重兜底，安全。
 */
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useSSE, matchesScope, type SSEEvent } from "@/hooks/use-sse";
import { concatText, mergePartsById } from "@/lib/message-parts-merge";

/** SSE 高频事件触发的全局失效合并（1s 尾沿，按 queryKey 分组）。 */
const invalidateTimers = new Map<string, ReturnType<typeof setTimeout>>();

function invalidateQueriesDebounced(
  queryClient: QueryClient,
  queryKey: QueryKey,
): void {
  const key = JSON.stringify(queryKey);
  const existing = invalidateTimers.get(key);
  if (existing) clearTimeout(existing);
  invalidateTimers.set(
    key,
    setTimeout(() => {
      invalidateTimers.delete(key);
      queryClient.invalidateQueries({ queryKey });
    }, 1000),
  );
}

const EVENT = {
  CHAT_MESSAGE_NEW: "chat.message.new",
  AGENT_LOADING: "agent.loading",
  AGENT_ERROR: "agent.error",
  TASK_STATUS_CHANGED: "task.status.changed",
  TEAM_CHANGED: "team.changed",
  ARTIFACT_SUBMITTED: "artifact.submitted",
  ISSUE_CHANGED: "issue.changed",
  SESSION_UPDATED: "session.updated",
  MESSAGE_PART_DELTA: "message.part.delta",
  AGENT_STATUS: "agent.status",
  AGENT_QUESTION: "agent.question",
  RECEIPT_ACKED: "receipt.acked",
  RECEIPT_EXPIRED: "receipt.expired",
  ROUND_COMPLETE: "round.complete",
  ROUND_STALE: "round.stale",
} as const;

/* ------------------------------ 事件 payload 类型（对齐后端） ------------------------------ */

/** 消息发送方（对齐 event.constants SENDER_TYPE）。 */
export type RealtimeSenderType = "user" | "agent" | "system" | "external";

/** 消息内容（后端 messages.content Json：{text, parts}；Phase 2 parts 恒空数组）。 */
export interface RealtimeMessageContent {
  text: string;
  parts?: unknown[];
}

/** chat.message.new payload.message（对齐 ChatService.toMessageDto）。 */
export interface RealtimeChatMessage {
  id: string;
  channelId: string;
  senderType: RealtimeSenderType;
  senderId: string | null;
  /** 外部渠道消息：关联的 external_users.id（eeu_/eu_ 前缀）；非外部消息为 null。
   *  senderId 是入站当时的展示名快照，外部用户改名后应以该 id 查目录取最新姓名。 */
  externalUserId?: string | null;
  /** T6 实例语义：消息归属实例 id（ta_ 前缀；agent 回复精确归属，同 agent 多实例区分） */
  senderInstanceId?: string | null;
  content: RealtimeMessageContent;
  mentions: unknown[];
  /** UX-10 附件（客户端先 POST /uploads 拿 url 随消息提交；无附件为 null）。
   *  多附件上线后为**首个附件的兼容投影**；新代码请读 attachments 数组。 */
  attachmentUrl?: string | null;
  attachmentName?: string | null;
  attachmentType?: string | null;
  /** 多附件（后端 toMessageDto.attachments = [{url,name,size?,ext}]，≤10；无附件为 null/缺省）。 */
  attachments?: Array<{ url: string; name: string; size?: number; ext: string }> | null;
  status: string;
  createdAt: string;
}

/** chat.message.new 事件 payload：{ message }（08 篇 §7.3 先落库后广播）。 */
export interface ChatMessageEvent {
  message: RealtimeChatMessage;
}

/** task.status.changed 事件 payload（对齐 T7 transition 广播，task.status.changed 为 global scope）。 */
export interface TaskStatusEvent {
  taskId: string;
  from: string | null;
  to: string;
  actorType: string;
  actorId: string;
}

/** agent.loading 事件 payload（对齐 ChatService 第 7 步广播，task scope，phase=thinking）。 */
export interface AgentLoadingEvent {
  taskId: string;
  agentId: string;
  /** T6 实例语义：目标实例 id（ta_ 前缀；同 agent 多实例各自 loading） */
  instanceId?: string | null;
  sessionId: string | null;
  phase: string;
}

/** agent.error 事件 payload（09 篇 §4.2；后端 worker 回流后 emit，Phase 3 前仅定义契约）。 */
export interface AgentErrorEvent {
  taskId: string;
  agentId: string;
  /** T6 实例语义：目标实例 id（ta_ 前缀；同 agent 多实例错误各自归属） */
  instanceId?: string | null;
  messageId?: string | null;
  level?: string;
  /** 真实错误文本（ingress 广播 payload.error，如「执行失败：…Invalid API key. (HTTP 401)」）。 */
  error?: string;
  /** 错误分类（ingress 从 error 文本推断：auth_failed/quota_exceeded/model_busy/model_error；旧广播可能缺失）。 */
  errorType?: string;
  message?: string;
}

/** team.changed 事件 payload（对齐 T8 updateTeam 广播，逐 Agent 一条，task scope）。 */
export interface TeamChangedEvent {
  taskId: string;
  action: "add" | "remove";
  agentId: string;
}

/** artifact.submitted 事件 payload（对齐 T12 产出物提交广播，task scope）。 */
export interface ArtifactSubmittedEvent {
  taskId: string;
  artifactId?: string;
  version?: number | null;
  type: string;
  title: string;
  content?: string;
  fileRef?: string;
  agentId?: string | null;
}

/** issue.changed 事件 payload（对齐后端 IssuesService.notifyIssueChanged，task scope，is_0000000020）。 */
export interface IssueChangedEvent {
  taskId: string;
  issueId: string;
  /** create | update | transition。 */
  action: string;
  fromStatus: string | null;
  status: string;
  actorType: string;
  actorId: string | null;
}

/**
 * session.updated 事件 payload（对齐 EVENT_TYPES.SESSION_UPDATED 实际 emit，方案 A worker 回流）。
 * 注意：后端 emit 仅含 {sessionId, status, workerId}——不含 taskId/agentId，前端无法直接定位
 * 所属 Agent，须经 agent.loading / agent.status 事件（payload 带 sessionId+agentId）建立
 * sessionId→agentId 映射后再更新成员状态（页面回调内过滤）。
 * status 对齐 SESSION_STATUS：running（任务执行中）→「工作中」；idle（等待下一条消息）→「空闲」；
 * active 为 bind 后初始态；frozen / archived 为会话终止。
 */
export interface SessionUpdatedEvent {
  sessionId: string | null;
  status: string | null;
  workerId: string;
  /** 后台 shell 任务列表（仅运行中项）；出现该字段表示本次是后台任务状态更新。 */
  backgroundTasks?: Array<{
    id: string;
    command?: string;
    status?: string;
    pid?: number;
    startedAt?: string;
  }> | null;
  /** 事件归属（后台任务事件携带，供 team 域前端过滤放行）。 */
  taskId?: string | null;
  teamId?: string | null;
}

/** delta-only 帧的 message 骨架：仅含定位消息所需字段，不含 content / mentions / attachments。 */
export interface MessagePartDeltaSkeleton {
  id: string;
  channelId: string;
  senderType: RealtimeSenderType;
  senderId: string | null;
  senderInstanceId?: string | null;
  status: "processing";
  createdAt: string;
}

/** 新格式 delta-only 帧（deltaOnly === true）：delta 仅含本次增量 parts（已归一）。 */
export interface MessagePartDeltaOnlyEvent {
  message: MessagePartDeltaSkeleton;
  delta: Array<Record<string, unknown>>;
  deltaOnly: true;
}

/** 旧格式全量快照帧（无 deltaOnly，滚动发布兼容）：message = 累积后的完整消息。 */
export interface MessagePartDeltaLegacyEvent {
  message: RealtimeChatMessage;
  delta: unknown[];
  deltaOnly?: false;
}

export type MessagePartDeltaEvent =
  | MessagePartDeltaOnlyEvent
  | MessagePartDeltaLegacyEvent;

/** onMessagePartDelta 回调载荷：无论收到哪种帧，message 恒为合并后的完整消息。 */
export interface MessagePartDeltaCallbackPayload {
  message: RealtimeChatMessage;
  delta: unknown[];
  deltaOnly?: boolean;
}

/**
 * agent.status 事件 payload（对齐 EVENT_TYPES.AGENT_STATUS，T1 契约；worker 回流后 emit）。
 * 与 agent.loading 的差异：loading 是阶段（thinking/operating），status 是终结态收敛信号，
 * status=running 表示会话开始执行、completed/failed 表示执行结束（可据此收敛 loading）。
 */
export interface AgentStatusEvent {
  taskId?: string | null;
  agentId?: string | null;
  /** T6 实例语义：目标实例 id（ta_ 前缀；同 agent 多实例状态各自归属） */
  instanceId?: string | null;
  sessionId?: string | null;
  status: string;
}

/** receipt.acked / receipt.expired 事件 payload（对齐后端 ReceiptEventPayload，Todo 5）。 */
export interface ReceiptEvent {
  receiptId: string;
  messageId: string | null;
  taskId: string | null;
  teamId: string;
  channelId?: string | null;
  fromInstanceId: string;
  toInstanceId: string;
  status: "acked" | "expired";
  ackedAt?: string | null;
  nudgeCount?: number;
}

/** round.complete / round.stale 事件 payload（对齐后端 RoundEventPayload，Todo 5）。 */
export interface RoundEvent {
  issueId: string;
  taskId: string | null;
  teamId: string;
  channelId?: string | null;
  round: number;
  version: number;
  received: string[];
  expected: string[];
  reason?: string;
}

/** serve question 选项（对齐 worker SessionQuestionOption）。 */
export interface RealtimeQuestionOption {
  label: string;
  description: string;
}

/** serve question 单条（对齐 worker SessionQuestionInfo / ingress AgentQuestion.content.questions）。 */
export interface RealtimeQuestionInfo {
  question: string;
  header: string;
  options: RealtimeQuestionOption[];
  multiple?: boolean;
  custom?: boolean;
}

/** secret_input 变量元数据条目（对齐 server createSecretForPlatform content.variables：只有 name/secret）。 */
export interface RealtimeSecretVariable {
  name: string;
  secret?: boolean;
}

/**
 * secret_input content（对齐 server createSecretForPlatform 落库形状）：
 * 只含模板与变量元数据，**不含也不会含任何 secret 值**（值只经 reply 请求体提交）。
 */
export interface RealtimeSecretContent {
  source?: string;
  template?: string;
  variables?: RealtimeSecretVariable[];
  reason?: string | null;
}

/**
 * agent.question 事件 payload（对齐 EVENT_TYPES.AGENT_QUESTION，ingress 落库后 broadcast / reply 后收敛）。
 * kind=question：content = {questions: RealtimeQuestionInfo[]}；kind=permission：content = {title, pattern, type}；
 * kind=secret_input：content = {source, template, variables, reason}（只读模板 + 变量元数据，无值）。
 * resolved=true 表示该 question 已被回复（前端据此关闭弹窗）。
 */
export interface RealtimeQuestionEvent {
  question: {
    id: string;
    requestId: string;
    sessionId: string;
    taskId: string | null;
    agentId: string | null;
    kind: "question" | "permission" | "secret_input";
    content:
      | { questions: RealtimeQuestionInfo[] }
      | { title?: string; pattern?: string | string[] | null; type?: string }
      | RealtimeSecretContent;
    status: string;
    /** 托管模式标记：任务开启托管时请求改由主 Agent 确认，页面不弹窗。 */
    managedMode?: boolean;
  };
  taskId: string | null;
  agentId: string | null;
  sessionId: string;
  resolved?: boolean;
}

/** 消息列表缓存结构（对齐 GET /channels/:id/messages 分页响应 {items, nextCursor}）。 */
export interface ChannelMessagesCache {
  items: RealtimeChatMessage[];
  nextCursor: string | null;
}

/**
 * delta-only 缓存未命中的 REST 收敛失效去重表（有界 FIFO，最多 200 个 messageId）：
 * 避免断线补拉重放大量 delta 时对同一频道反复 invalidateQueries 造成请求风暴。
 */
const MAX_DELTA_MISS_INVALIDATIONS = 200;
const deltaMissInvalidatedIds = new Set<string>();

function invalidateDeltaMissOnce(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
): void {
  if (deltaMissInvalidatedIds.has(messageId)) return;
  if (deltaMissInvalidatedIds.size >= MAX_DELTA_MISS_INVALIDATIONS) {
    const oldest = deltaMissInvalidatedIds.values().next().value;
    if (oldest !== undefined) deltaMissInvalidatedIds.delete(oldest);
  }
  deltaMissInvalidatedIds.add(messageId);
  void queryClient.invalidateQueries({ queryKey: ["channel", channelId, "messages"] });
}

/* ------------------------------ hook 选项 ------------------------------ */

export interface UseRealtimeEventsOptions {
  scope?: string;
  enabled?: boolean;
  skipHistory?: boolean;
  onMessage?: (payload: ChatMessageEvent, event: SSEEvent<ChatMessageEvent>) => void;
  onTaskStatusChanged?: (payload: TaskStatusEvent, event: SSEEvent<TaskStatusEvent>) => void;
  onAgentLoading?: (payload: AgentLoadingEvent, event: SSEEvent<AgentLoadingEvent>) => void;
  onAgentError?: (payload: AgentErrorEvent, event: SSEEvent<AgentErrorEvent>) => void;
  onTeamChanged?: (payload: TeamChangedEvent, event: SSEEvent<TeamChangedEvent>) => void;
  onArtifactSubmitted?: (payload: ArtifactSubmittedEvent, event: SSEEvent<ArtifactSubmittedEvent>) => void;
  onIssueChanged?: (payload: IssueChangedEvent, event: SSEEvent<IssueChangedEvent>) => void;
  onSessionUpdated?: (payload: SessionUpdatedEvent, event: SSEEvent<SessionUpdatedEvent>) => void;
  onAgentStatus?: (payload: AgentStatusEvent, event: SSEEvent<AgentStatusEvent>) => void;
  onMessagePartDelta?: (payload: MessagePartDeltaCallbackPayload, event: SSEEvent<MessagePartDeltaEvent>) => void;
  onAgentQuestion?: (payload: RealtimeQuestionEvent, event: SSEEvent<RealtimeQuestionEvent>) => void;
  onReceiptAcked?: (payload: ReceiptEvent, event: SSEEvent<ReceiptEvent>) => void;
  onReceiptExpired?: (payload: ReceiptEvent, event: SSEEvent<ReceiptEvent>) => void;
  onRoundComplete?: (payload: RoundEvent, event: SSEEvent<RoundEvent>) => void;
  onRoundStale?: (payload: RoundEvent, event: SSEEvent<RoundEvent>) => void;
}

/**
 * Phase 2 实时事件桥：共享 useSSE 单例连接（scope=all），按 options.scope 前端过滤分发。
 * 回调与 useSSE 同语义：存于 ref，父组件 re-render 不重建连接。
 */
export function useRealtimeEvents(options: UseRealtimeEventsOptions): void {
  const {
    scope,
    enabled = true,
    skipHistory = true,
    onMessage,
    onTaskStatusChanged,
    onAgentLoading,
    onAgentError,
    onTeamChanged,
    onArtifactSubmitted,
    onIssueChanged,
    onSessionUpdated,
    onAgentStatus,
    onMessagePartDelta,
    onAgentQuestion,
    onReceiptAcked,
    onReceiptExpired,
    onRoundComplete,
    onRoundStale,
  } = options;
  const queryClient = useQueryClient();

  useSSE<unknown>({
    scope: "all",
    enabled,
    skipHistory,
    onEvent: (ev) => {
      if (!matchesScope(ev, scope)) return;
      switch (ev.type) {
        case EVENT.CHAT_MESSAGE_NEW: {
          const payload = ev.payload as ChatMessageEvent;
          upsertMessage(queryClient, payload.message);
          onMessage?.(payload, ev as SSEEvent<ChatMessageEvent>);
          break;
        }
        case EVENT.TASK_STATUS_CHANGED: {
          const payload = ev.payload as TaskStatusEvent;
          // 看板缓存 queryKey 前缀 ["tasks", teamId, status] 一并失效重取（1s 内多条状态变更合并一次）
          invalidateQueriesDebounced(queryClient, ["tasks"]);
          onTaskStatusChanged?.(payload, ev as SSEEvent<TaskStatusEvent>);
          break;
        }
        case EVENT.AGENT_LOADING:
          onAgentLoading?.(ev.payload as AgentLoadingEvent, ev as SSEEvent<AgentLoadingEvent>);
          break;
        case EVENT.AGENT_ERROR:
          onAgentError?.(ev.payload as AgentErrorEvent, ev as SSEEvent<AgentErrorEvent>);
          break;
        case EVENT.TEAM_CHANGED:
          onTeamChanged?.(ev.payload as TeamChangedEvent, ev as SSEEvent<TeamChangedEvent>);
          break;
        case EVENT.ARTIFACT_SUBMITTED:
          onArtifactSubmitted?.(ev.payload as ArtifactSubmittedEvent, ev as SSEEvent<ArtifactSubmittedEvent>);
          break;
        case EVENT.ISSUE_CHANGED:
          onIssueChanged?.(ev.payload as IssueChangedEvent, ev as SSEEvent<IssueChangedEvent>);
          break;
        case EVENT.SESSION_UPDATED:
          onSessionUpdated?.(ev.payload as SessionUpdatedEvent, ev as SSEEvent<SessionUpdatedEvent>);
          break;
        case EVENT.AGENT_STATUS:
          onAgentStatus?.(ev.payload as AgentStatusEvent, ev as SSEEvent<AgentStatusEvent>);
          break;
        case EVENT.MESSAGE_PART_DELTA: {
          const payload = ev.payload as MessagePartDeltaEvent;
          const sseEvent = ev as SSEEvent<MessagePartDeltaEvent>;
          if (payload.deltaOnly !== true) {
            // 旧全量快照帧：保持原行为不变（滚动发布期间新旧 server/worker 混跑）。
            upsertMessage(queryClient, payload.message);
            onMessagePartDelta?.(payload, sseEvent);
            break;
          }
          // delta-only 帧：仅携带增量 parts + 消息定位骨架，从缓存取完整消息后按 part.id 合并。
          const key = ["channel", payload.message.channelId, "messages"] as const;
          const cached = queryClient.getQueryData<ChannelMessagesCache>(key);
          const old = cached?.items.find((m) => m.id === payload.message.id);
          if (!old || old.status !== "processing") {
            // 缓存未命中（重连间隙 / 缓存被 capMessages 裁掉）：不凭空造无 content 的消息，
            // 也不触发回调；最多按 messageId 失效一次该频道缓存，交给 REST 收敛。
            if (!old) {
              invalidateDeltaMissOnce(queryClient, payload.message.channelId, payload.message.id);
            }
            break;
          }
          const mergedParts = mergePartsById(old.content?.parts ?? [], payload.delta, {
            monotonicText: true,
          });
          const mergedMessage: RealtimeChatMessage = {
            ...old,
            status: "processing",
            content: {
              ...old.content,
              parts: mergedParts,
              text: concatText(mergedParts),
            },
          };
          // 复用 upsertMessage 的 capMessages 与终态守卫；回调仍收到完整合并后的 message。
          upsertMessage(queryClient, mergedMessage);
          onMessagePartDelta?.(
            { message: mergedMessage, delta: payload.delta, deltaOnly: true },
            sseEvent,
          );
          break;
        }
        case EVENT.AGENT_QUESTION:
          onAgentQuestion?.(ev.payload as RealtimeQuestionEvent, ev as SSEEvent<RealtimeQuestionEvent>);
          break;
        case EVENT.RECEIPT_ACKED:
          onReceiptAcked?.(ev.payload as ReceiptEvent, ev as SSEEvent<ReceiptEvent>);
          break;
        case EVENT.RECEIPT_EXPIRED:
          onReceiptExpired?.(ev.payload as ReceiptEvent, ev as SSEEvent<ReceiptEvent>);
          break;
        case EVENT.ROUND_COMPLETE:
          onRoundComplete?.(ev.payload as RoundEvent, ev as SSEEvent<RoundEvent>);
          break;
        case EVENT.ROUND_STALE:
          onRoundStale?.(ev.payload as RoundEvent, ev as SSEEvent<RoundEvent>);
          break;
      }
    },
  });
}

/**
 * 消息缓存硬上限（后台标签页内存泄漏兜底）：
 * React Query 默认在标签页不可见时暂停 refetchInterval，后台挂机时 SSE 仍持续
 * upsert 新消息，而 REST 的 limit=50 轮询不会再复位缓存 → items 与全量渲染的
 * DOM 会随时间无界增长直至浏览器 OOM。这里对缓存做条数 + 体积双上限，保留最新窗口。
 * 100 条 = REST 单次窗口 50 + 一次「加载更多」的余量。
 */
const MAX_CACHED_MESSAGES = 100;
const MAX_CACHED_MESSAGE_CHARS = 2_000_000;

/** 轻量估算单条消息文本体积（避免每帧 JSON.stringify 全量消息）。 */
function approximateMessageChars(m: RealtimeChatMessage): number {
  let n = (m.content?.text?.length ?? 0) * 2;
  for (const part of m.content?.parts ?? []) {
    if (part && typeof part === "object") {
      for (const v of Object.values(part as Record<string, unknown>)) {
        if (typeof v === "string") n += v.length;
      }
    }
  }
  return n + 128;
}

/** 从头部淘汰最旧消息，保证条数与文本体积有界；流式 processing 消息在尾部不会被裁掉。 */
export function capMessages(items: RealtimeChatMessage[]): RealtimeChatMessage[] {
  let total = 0;
  for (const m of items) total += approximateMessageChars(m);
  if (items.length <= MAX_CACHED_MESSAGES && total <= MAX_CACHED_MESSAGE_CHARS) {
    return items;
  }
  let start = 0;
  let kept = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const size = approximateMessageChars(items[i]);
    // 至少保留最后一条（正在流式生成的消息），避免把当前消息裁空
    if (start > 0 && kept + size > MAX_CACHED_MESSAGE_CHARS) break;
    kept += size;
    start = i;
  }
  return items.slice(Math.max(start, items.length - MAX_CACHED_MESSAGES));
}

/**
 * 消息 upsert（幂等 + 终态优先 + 有界缓存）：
 * - 同 id 已存在且缓存为 processing（流式中）→ 替换为新消息（delta 累积内容 / 最终 sent 终态化）；
 * - 同 id 已存在且缓存非 processing（已终态）→ 跳过——断线重放的历史 delta 比当前内容旧，
 *   不得覆盖终态（终态由 chat.message.new 或后续 delta 写入）；
 * - 不存在 → 按 createdAt 有序插入；
 * - 写回前统一 capMessages，防止后台标签页累积无界。
 * 无既有缓存时不凭空创建，交由页面 onMessage/onMessagePartDelta 自行处理。
 * queryKey 可显式指定：群聊「成员过程」视图与私聊频道共用消息 DTO，但缓存键不同。
 */
export function upsertMessage(
  queryClient: QueryClient,
  message: RealtimeChatMessage,
  queryKey: QueryKey = ["channel", message.channelId, "messages"],
): void {
  queryClient.setQueryData<ChannelMessagesCache>(
    queryKey,
    (old) => {
      if (!old) return old; // 无缓存：不创建，避免与页面首次 fetch 竞争
      const idx = old.items.findIndex((m) => m.id === message.id);
      if (idx === -1) {
        // **按 createdAt 有序插入**（不能简单 append）。
        // 实测问题：用户发消息后 agent 回复到达时，若 append 到末尾，会出现
        // 「agent 回复显示在用户消息之后」但**用户的下一条消息又插到它下面**，
        // 表现为"我的消息在回复下面"、随后又变成"所有回复堆在下方"。
        // 正确做法：以 createdAt 为序插入到第一个更大的消息之前
        //（processing 行的后置由服务端排序负责，此处只保证时间序）。
        const items = [...old.items];
        const at = Date.parse(message.createdAt as string);
        let i = items.length;
        if (!Number.isNaN(at)) {
          for (let k = 0; k < items.length; k += 1) {
            const t = Date.parse(items[k].createdAt as string);
            if (!Number.isNaN(t) && t > at) {
              i = k;
              break;
            }
          }
        }
        items.splice(i, 0, message);
        return { ...old, items: capMessages(items) };
      }
      if (old.items[idx].status !== "processing") return old; // 终态优先：补拉重放不覆盖
      // 流式单调守卫（defense-in-depth，后端已是权威）：processing 期间不让同一 part.id
      // 的 text/reasoning 文本变短——乱序/回退帧不得把已渲染的更长文本替换掉。
      if (message.status === "processing" && regressesTextualParts(old.items[idx], message)) {
        return old;
      }
      const items = [...old.items];
      items[idx] = message;
      return { ...old, items: capMessages(items) };
    },
  );
}

/** 文本类 part 的候选文本字段（与后端 partTextualValue 同口径）。 */
function textualPartValue(part: unknown): string {
  if (part === null || typeof part !== "object") return "";
  const p = part as Record<string, unknown>;
  if (p.type !== "text" && p.type !== "reasoning" && p.type !== "thinking") return "";
  let out = "";
  for (const key of ["text", "summary", "thoughts", "detail"] as const) {
    const v = p[key];
    if (typeof v === "string") out += v;
  }
  return out;
}

/**
 * 新消息是否让某个同 id 的 text/reasoning part 文本变短（回退）。
 * 只比长度：更短即回退（后端已保证非回退帧是真前缀/后缀扩展，这里是最廉价的兜底）。
 */
function regressesTextualParts(
  oldMsg: RealtimeChatMessage,
  newMsg: RealtimeChatMessage,
): boolean {
  const oldById = new Map<string, number>();
  for (const part of oldMsg.content?.parts ?? []) {
    const p = part as Record<string, unknown> | null;
    const id = p && typeof p.id === "string" && p.id.length > 0 ? p.id : undefined;
    if (id !== undefined) oldById.set(id, textualPartValue(part).length);
  }
  if (oldById.size === 0) return false;
  for (const part of newMsg.content?.parts ?? []) {
    const p = part as Record<string, unknown> | null;
    const id = p && typeof p.id === "string" && p.id.length > 0 ? p.id : undefined;
    if (id === undefined) continue;
    const prevLen = oldById.get(id);
    if (prevLen === undefined) continue;
    if (textualPartValue(part).length < prevLen) return true;
  }
  return false;
}
