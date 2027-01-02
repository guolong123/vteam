"use client";

import { Icon } from "@/src/components/ui/icon";
/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * 团队会话页（任务与聊天分离后：团队唯一聊天入口）
 * =============================================
 * - 常驻团队群聊（team_group 频道一团队一群）+ 私聊 Tabs（teamMember 维度 /dm-channels）
 * - 左侧完整成员面板（model chip/启用禁用/重置会话/添加实例/更多菜单，共享 TeamMembersPanel）
 * - 可拖拽 + 可收起面板（useSidePanel 左 224 / 右 300 + PanelGutter，宽度与收起态持久化）
 * - 弹窗：QuestionModal / IssueDetailModal / TaskInfoEditModal（评审与计划内联于右侧三 Tab，不再单独成区）
 * - 右侧 TaskRightTabs（状态/配置/产出三 Tab，effectivePanelTaskId 驱动；队列与记忆已在状态 Tab 内展示）
 * - 实时：team: + channel:（群聊/私聊） + global（会话统一团队域后不再订阅 task:）
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import {
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
} from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError, readableErrorMessage } from "@/lib/errors";
import { isGroupedWithPrevious } from "@/lib/message-grouping";
import { groupSystemMessages } from "@/src/lib/system-message-grouping";
import { toolProducedMessageIds } from "@/lib/tool-summary";
import {
  dateSeparatorFlags,
  formatDateSeparatorLabel,
  localDateKey,
} from "@/lib/date-separator";
import { resolveDisplayAuthor } from "@/lib/display-author";
import { messageInitials } from "@/lib/message-initials";
import { shouldHideInjectedOnlyMessage } from "@/lib/message-visibility";
import { useAuthStore } from "@/lib/stores/authStore";
import { canManageCurrentSpace } from "@/lib/permissions";
import { messagesApi } from "@/src/api/messages";
import { useChatPrefsStore } from "@/lib/stores/chat-prefs-store";
import {
  capMessages,
  upsertMessage,
  useRealtimeEvents,
  type RealtimeChatMessage,
} from "@/hooks/use-realtime";
import type {
  AgentStatusEvent,
  ChannelMessagesCache,
  RealtimeQuestionEvent,
  SessionUpdatedEvent,
} from "@/hooks/use-realtime";
import {
  AgentAvatar,
  ChatBubble,
  ConfirmDialog,
  InlineNotice,
  MessageInput,
  QueryErrorState,
  Skeleton,
} from "@/src/components/ui";
import type { MessageInputHandle } from "@/src/components/ui/message-input";
import { useFileDrop } from "@/hooks/use-file-drop";
import type {
  ChatBubbleAttachment,
  MentionableAgent,
  SendMessagePayload,
} from "@/src/components/ui";
import { teamsApi, type TeamDto, type TeamMemberDto } from "@/src/api/teams";
import {
  LoadingIndicator,
  MsgError,
  QuestionModal,
  MsgParts,
  SystemMarker,
  SYSTEM_MARKER_COLLAPSE_THRESHOLD,
} from "@/src/components/chat";
import type {
  QuestionModalData,
  QuestionModalSubmitPayload,
} from "@/src/components/chat";
import { IssueDetailModal } from "@/src/components/tasks/issue-detail-modal";
import { TaskDetailDrawer } from "@/src/components/tasks/TaskDetailDrawer";
import { TaskInfoEditModal } from "@/src/components/tasks/TaskInfoEditModal";
import {
  TeamMembersPanel,
  roleOptionsOf,
  customAgentsOf,
  type AgentItem,
  type AddInstancePayload,
} from "@/src/components/teams/TeamMembersPanel";
import { PanelGutter, PanelExpandRail } from "@/src/components/layout";
import { useIsMobile } from "@/src/components/auth/BrandPanel";
import { TeamSwitcher } from "@/src/components/teams/TeamSwitcher";
import { stripInjectedContext } from "@/lib/strip-injected-context";
import { stripExternalChannelPrefix } from "@/lib/strip-external-channel";
import { TaskRightTabs } from "@/src/components/teams/TeamRightPanel";
import { MemberProcessAggregate } from "@/src/components/chat/dsh/member-process-aggregate";
import {
  MessageNavigator,
  type MessageNavAnchor,
} from "@/src/components/chat/message-navigator";
import { useSidePanel } from "@/src/hooks/use-side-panel";
import { useChatCompact } from "@/src/hooks/use-chat-compact";
import type {
  TaskDetail,
  TaskInstance,
  ArtifactItem,
  ArtifactsResponse,
  TaskArtifactFilterState,
  TaskIssueFilterState,
} from "@/src/components/tasks/task-detail-types";
import {
  DEFAULT_TASK_ARTIFACT_FILTERS,
  DEFAULT_TASK_ISSUE_FILTERS,
  docIdFor,
} from "@/src/components/tasks/task-detail-types";
import {
  type RoleKey,
  ROLE_KEYS,
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  messageFontSize,
  shadow,
} from "@/src/theme/tokens";
import { formatClockTime } from "@/lib/datetime-format";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

type SessionAgent = {
  id: string;
  instanceId: string;
  name: string;
  role: RoleKey;
  seq: number;
  main: boolean;
  enabled: boolean | null;
  overrideModelId: string | null;
  preferredWorkerId: string | null;
  /** 会话当前实际绑定的 worker 节点（null = 尚无会话 / 未绑定）。 */
  currentWorkerId: string | null;
};

function taskInstancesToSessionAgents(
  instances: TaskInstance[],
): SessionAgent[] {
  return instances.map((instance) => {
    const role =
      instance.role && (ROLE_KEYS as readonly string[]).includes(instance.role)
        ? (instance.role as RoleKey)
        : (toRole(instance.agentId) ?? "developer");
    // 任务实例 DTO 的成员级首选 worker（服务端 tasks.service 投影与团队 DTO 同值返回）；
    // TaskInstance 类型未声明该字段（成员展示形状 MemberView 才有），照抄上一行 in 收窄读法，缺一层即回显丢失。
    const preferredWorkerId =
      "preferredWorkerId" in instance &&
      typeof instance.preferredWorkerId === "string"
        ? instance.preferredWorkerId
        : null;
    // 会话当前实际绑定的 worker 节点：与上面的「首选」可能不同——服务端在下一次派发时
    // 才把会话迁到首选节点，且仅当目标节点当前可用。沿用同样的 in 收窄读法，
    // 服务端未下发该字段时回退 null（成员尚未跑过），不静默丢值。
    const currentWorkerId =
      "currentWorkerId" in instance &&
      typeof instance.currentWorkerId === "string"
        ? instance.currentWorkerId
        : null;
    return {
      id: instance.agentId,
      instanceId: instance.id,
      name: instance.alias ?? instance.name,
      role,
      seq: instance.seq,
      main: instance.main,
      enabled: instance.enabled ?? true,
      overrideModelId: instance.overrideModelId ?? null,
      preferredWorkerId,
      currentWorkerId,
    };
  });
}

function isTaskParam(value: string | null): value is string {
  return value !== null && /^t_[A-Za-z0-9_-]+$/.test(value);
}

function toRole(agentId: string): RoleKey | null {
  const rest = agentId.startsWith("a_") ? agentId.slice(2) : agentId;
  if ((ROLE_KEYS as readonly string[]).includes(rest)) return rest as RoleKey;
  return null;
}
/** 消息 DTO attachments 数组元素的宽松读取形状（服务端已校验，前端仍防御脏数据/历史广播）。 */
type RawMessageAttachment = {
  url: string;
  name?: unknown;
  size?: unknown;
  ext?: unknown;
  /** 产出物归属（2026-11-20）：产出物挂附件时才有，字符串 id。 */
  artifactId?: unknown;
  taskId?: unknown;
};

/**
 * 消息附件归一化（多附件契约）：
 * - 优先读消息 DTO 新增的 `attachments` 数组（服务端 ≤10，元素 {url,name,size?,ext}）；
 * - 历史消息无该字段（或空数组）时回退 legacy 三字段 attachmentUrl/Name/Type 合成单元素，
 *   保证旧数据、旧广播仍按单附件展示；
 * - 两者都没有 → 空数组，调用方按「无附件」处理（不渲染附件区）。
 * 非对象 / url 非字符串的元素直接丢弃（脏数据不让整条消息渲染崩掉）。
 */
function resolveMessageAttachments(
  msg: RealtimeChatMessage,
): ChatBubbleAttachment[] {
  const raw = (msg as unknown as { attachments?: unknown }).attachments;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw
      .filter(
        (item): item is RawMessageAttachment =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as RawMessageAttachment).url === "string",
      )
      .map((item) => {
        const attachment: ChatBubbleAttachment = {
          url: item.url,
          // name 缺失时回落 url（与后端历史兜底口径一致）
          name:
            typeof item.name === "string" && item.name.length > 0
              ? item.name
              : item.url,
          ext: typeof item.ext === "string" ? item.ext : "",
        };
        if (typeof item.size === "number") attachment.size = item.size;
        // 产出物归属（2026-11-20）：有值时点击进完整文档站（与右侧附件清单一致）
        if (typeof item.artifactId === "string" && item.artifactId) {
          attachment.artifactId = item.artifactId;
          if (typeof item.taskId === "string" && item.taskId) {
            attachment.taskId = item.taskId;
          }
        }
        return attachment;
      });
  }
  // legacy 兼容：旧三字段合成单元素（老消息 / 老广播）
  if (msg.attachmentUrl) {
    return [
      {
        url: msg.attachmentUrl,
        name: msg.attachmentName ?? msg.attachmentUrl,
        ext: msg.attachmentType ?? "",
      },
    ];
  }
  return [];
}

/**
 * questionQueue 条目（QuestionModalData + sessionId）：
 * server AgentQuestionDto / agent.question 事件都带 sessionId，QuestionModalData 未声明，
 * 工具卡 awaiting-input 的「同会话」派生要用它（sensitive-command-tool todo 8）。
 */
type SessionQuestionData = QuestionModalData & { sessionId?: string | null };

interface ChannelItem {
  id: string;
  type: string;
  teamId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  teamMemberId?: string | null;
}
interface MessagesResponse {
  items: RealtimeChatMessage[];
  nextCursor: string | null;
}
type SessionHistorySource = "session" | "db";
interface MessagesWithSource extends MessagesResponse {
  source?: SessionHistorySource;
}
interface AgentsResponse {
  items: AgentItem[];
  total: number;
}

/** 团队任务列表行（GET /tasks?teamId=；与右侧面板/teams/[id]/tasks 共用缓存形状）。 */
interface TeamTaskListItem {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  startedAt?: string | null;
  pendingReviewAt?: string | null;
  completedAt?: string | null;
}
interface TeamTaskListResponse {
  items: TeamTaskListItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** sessionId → agentId/instanceId 映射上限，防止长时间运行会话不断重建时单调增长。 */
const MAX_SESSION_MAPPINGS = 200;

/** 外部用户目录缺省值：模块级常量，避免每次渲染新建 {} 使 resolveMessage 回调失效。 */
const EMPTY_EXTERNAL_USER_NAMES: Record<string, string> = {};

export function TeamSessionView({
  teamId: teamIdProp,
  /** embedded=true：作为 /chat 群聊态内容区，隐藏页头与左侧成员面板（由 /chat 提供外壳）。 */
  embedded = false,
  /** /chat 自绘右侧「任务/成员/产出」时隐藏旧任务面板。 */
  hideRightPanel = false,
  /** 群聊成员切换条：只看某成员的消息（null/空 = 全部）。 */
  filterMemberId = null,
  /** 私聊态：直接切到该平台成员的私聊 Tab（/chat 成员会话复用旧私聊实现）。 */
  privateMemberId = null,
  /** 隐藏消息区底部「操作中…停止」内联状态条（/chat 改为头像黄点表示进行中）。 */
  hideInlineStatus = false,
  /** 同源运行席位（/chat 父级按 seatPresenceById 派生）：传入后底部状态行与其同源。 */
  sharedRunningSeats,
  /** 同源后台任务席位（/chat 父级按 seatPresenceById 派生，仅 background 态）。 */
  sharedBackgroundSeats,
  /** 外部用户目录 id→最新姓名：外部渠道消息的 senderId 只是入站时展示名快照，
   *  改名后应显示目录里的最新姓名（群聊身份行）。缺省时退回 senderId。 */
  externalUserNameById = EMPTY_EXTERNAL_USER_NAMES,
  /** 整理模式（由 /chat 群头控制，避免开关单独占一行）。 */
  organizeMode,
  onOrganizeModeChange,
  /** embedded 模式下由 /chat 注入的群头（成员切换条 / 忙碌横幅），渲染在消息列顶部，
   *  这样外层 TeamSessionView 可撑满整行，右栏团队/任务面板从顶格开始（与成员面板一致）。 */
  embeddedHeader,
  /** 移动端群聊顶栏：打开外层会话列表抽屉。传入时才会渲染移动端专用顶栏。 */
  onOpenConversationList,
  /** 移动端成员视角：选中成员后打开外层成员信息抽屉。 */
  onOpenSelectedMemberPanel,
}: {
  teamId?: string;
  embedded?: boolean;
  hideRightPanel?: boolean;
  filterMemberId?: string | null;
  privateMemberId?: string | null;
  hideInlineStatus?: boolean;
  /** 同源运行席位列表（undefined=旧行为回退本地 SSE 状态；[]=明确当前无运行席位）。 */
  sharedRunningSeats?: Array<{
    teamMemberId: string;
    agentId: string;
    label: string;
  }>;
  /** 同源后台任务席位（本轮已结束但后台 shell 仍在跑）。 */
  sharedBackgroundSeats?: Array<{
    teamMemberId: string;
    agentId: string;
    label: string;
    count: number;
    command?: string;
  }>;
  externalUserNameById?: Record<string, string>;
  organizeMode?: boolean;
  onOrganizeModeChange?: (next: boolean) => void;
  embeddedHeader?: React.ReactNode;
  onOpenConversationList?: () => void;
  onOpenSelectedMemberPanel?: () => void;
} = {}) {
  const params = useParams<{ id: string }>();
  const teamId = teamIdProp ?? params?.id ?? "";
  const router = useRouter();
  const pathname = usePathname();
  const streamStyle = useChatPrefsStore((s) => s.streamStyle);
  const compactHeight = useChatCompact(900);
  const isMobile = useIsMobile();
  const user = useAuthStore((s) => s.user);
  const canManageSpace = canManageCurrentSpace(user);
  const queryClient = useQueryClient();
  const listRef = useRef<HTMLDivElement | null>(null);
  /** 用户是否贴在底部：上翻阅读历史时不再被流式输出强制拉回底部。 */
  const stickToBottomRef = useRef(true);
  /** 消息输入框命令式句柄：窗口级「拖入文件」转交给输入框，复用其校验/上传/附件 chip 全链路。 */
  const messageInputRef = useRef<MessageInputHandle | null>(null);

  const [input, setInput] = useState("");
  const [delivered, setDelivered] = useState(false);
  const [loadingByAgent, setLoadingByAgent] = useState<Record<string, string>>(
    {},
  );
  // loading key 最后更新时间（与 loadingByAgent 同 key；staleness 兜底 + 正常删除都同步维护）。
  const loadingSeenRef = useRef<Record<string, number>>({});
  const [errorByAgent, setErrorByAgent] = useState<Record<string, string>>({});
  const [errorTypeByAgent, setErrorTypeByAgent] = useState<
    Record<string, string>
  >({});
  const [sessionByAgent, setSessionByAgent] = useState<Record<string, string>>(
    {},
  );
  // DM Tab 未读红点（内存态，页面生命周期内有效；不持久化、不落 localStorage）：
  // key 为 Tab 键（instanceId ?? agentId），value 恒 true；切到该 Tab 时清除。
  const [unreadByInstance, setUnreadByInstance] = useState<
    Record<string, true>
  >({});
  const agentIdBySessionRef = useRef<Record<string, string>>({});
  const instanceIdBySessionRef = useRef<Record<string, string | null>>({});
  /**
   * 长时间挂机且会话不断重建（重置/压缩/新任务）时，sessionId 映射此前只增不删，
   * 会随会话数单调增长。新写入前按 FIFO 淘汰最旧映射，终态时主动遗忘。
   */
  const rememberSession = useCallback(
    (
      sessionId: string,
      agentId: string,
      instanceId?: string | null,
    ): void => {
      const bySession = agentIdBySessionRef.current;
      const byInstance = instanceIdBySessionRef.current;
      if (
        !(sessionId in bySession) &&
        Object.keys(bySession).length >= MAX_SESSION_MAPPINGS
      ) {
        // 非数字字符串键保持插入顺序，取首个即最旧
        const oldest = Object.keys(bySession)[0];
        delete bySession[oldest];
        delete byInstance[oldest];
      }
      bySession[sessionId] = agentId;
      byInstance[sessionId] = instanceId ?? null;
    },
    [],
  );
  const forgetSession = useCallback((sessionId: string): void => {
    delete agentIdBySessionRef.current[sessionId];
    delete instanceIdBySessionRef.current[sessionId];
  }, []);
  const [loadingMore, setLoadingMore] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  // pending question 单队列：head 即当前弹窗，后到的 pending 只入队不覆盖（终态后自动显示下一条）。
  const [questionQueue, setQuestionQueue] = useState<SessionQuestionData[]>([]);
  const pendingQuestion = questionQueue[0] ?? null;
  const [questionSubmitting, setQuestionSubmitting] = useState(false);
  // 当前弹窗切换时清掉上一条的提交中态，避免「处理中…」残留给下一条。
  useEffect(() => {
    setQuestionSubmitting(false);
  }, [pendingQuestion?.id]);
  const [detailIssueId, setDetailIssueId] = useState<string | null>(null);
  const [issueFilters, setIssueFilters] = useState<TaskIssueFilterState>({
    ...DEFAULT_TASK_ISSUE_FILTERS,
  });
  const [artifactFilters, setArtifactFilters] = useState<TaskArtifactFilterState>(
    { ...DEFAULT_TASK_ARTIFACT_FILTERS },
  );
  const [taskEditOpen, setTaskEditOpen] = useState(false);
  const [taskDetailOpen, setTaskDetailOpen] = useState(false);
  /** 详情抽屉目标任务 id（顶栏胶囊/任务列表行点击写入，与聚焦任务解耦）。 */
  const [taskDetailTaskId, setTaskDetailTaskId] = useState<string | null>(null);
  /** 计划文件上传：隐藏 input 触发（无原生控件样式依赖）+ 错误提示。 */
  // 会话操作反馈条（success=重置成功 / error=重置失败或找不到成员）；3s 自动消失（对齐 integrations/skills 页）。
  const [notice, setNotice] = useState<{ kind: string; text: string } | null>(
    null,
  );
  /** 会话历史回退平台表提示条：按「当前频道+席位」记住本轮关闭，不跨视图串扰。 */
  const [dismissedDbFallbackKey, setDismissedDbFallbackKey] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  /**
   * 左右两侧面板：拖拽调宽 + 收起（2026-11-18 小屏适配）。
   * 左成员面板只在非 embedded（旧页布局）时渲染；右任务面板在 /chat 群聊态由这里渲染。
   * compactBreakpoint 取 1180：标准 1280 桌面保持展开，更窄的屏默认收起右栏，
   * 把空间还给「消息 + 输入框」两列。
   */
  const membersPanel = useSidePanel({
    storageKey: "team-session-members-width",
    defaultWidth: 224,
    min: 160,
    max: 400,
    direction: "normal",
    compactBreakpoint: 1180,
  });
  const taskPanel = useSidePanel({
    storageKey: "team-session-right-width",
    defaultWidth: 300,
    min: 240,
    max: 520,
    direction: "inverse",
    compactBreakpoint: 1180,
  });

  /* ---------- 团队 + 任务列表 + 聚焦任务 ---------- */
  const teamQuery = useQuery({
    queryKey: ["team", teamId],
    queryFn: () => teamsApi.get(teamId),
    enabled: !!teamId && !!user?.id,
  });
  const team: TeamDto | undefined = teamQuery.data;

  const [pickedTaskId, setPickedTaskId] = useState<string | null>(null);
  /** 顶栏「+N」展开的活跃任务列表开合（hook 必须早于渲染守卫声明）。 */
  const [activeListOpen, setActiveListOpen] = useState(false);

  const searchParams = useSearchParams();
  const requestedTaskParam = searchParams.get("task");
  const requestedTaskId = isTaskParam(requestedTaskParam)
    ? requestedTaskParam
    : null;
  const requestedTaskQuery = useQuery({
    queryKey: ["task", requestedTaskId],
    queryFn: () => api.get<TaskDetail>(`/tasks/${requestedTaskId}`),
    enabled: !!requestedTaskId && !!user?.id,
  });
  const requestedTaskBelongsToTeam = requestedTaskQuery.data?.teamId === teamId;

  /** 团队任务列表（与 teams/[id]/tasks 与右侧面板共用 ["team-tasks", teamId] 缓存）。 */
  const teamTasksQuery = useQuery({
    queryKey: ["team-tasks", teamId],
    queryFn: () =>
      api.get<TeamTaskListResponse>("/tasks", {
        query: { teamId, page: 1, pageSize: 100 },
      }),
    enabled: !!teamId && !!user?.id,
  });
  const teamTaskItems = useMemo(
    () => teamTasksQuery.data?.items ?? [],
    [teamTasksQuery.data],
  );

  /** 兜底聚焦任务（并行化后不依赖 team.currentTaskId 调度语义）：
   *  优先级：最近 in_progress → blocked → pending_review → pending → null；同级按相关时间倒序。 */
  const fallbackPanelTaskId = useMemo(() => {
    const inList = (statuses: string[]) =>
      teamTaskItems.filter((t) => statuses.includes(t.status));
    const ts = (
      t: TeamTaskListItem,
      key: "startedAt" | "pendingReviewAt" | "createdAt",
    ) => new Date((t[key] as string | null) ?? t.createdAt).getTime();
    const pick = (
      statuses: string[],
      key: "startedAt" | "pendingReviewAt" | "createdAt",
    ) => inList(statuses).sort((a, b) => ts(b, key) - ts(a, key))[0] ?? null;
    return (
      (
        pick(["in_progress"], "startedAt") ??
        pick(["blocked"], "startedAt") ??
        pick(["pending_review"], "pendingReviewAt") ??
        pick(["pending"], "createdAt")
      )?.id ?? null
    );
  }, [teamTaskItems]);

  const effectivePanelTaskId =
    pickedTaskId ??
    (requestedTaskId &&
    requestedTaskQuery.isSuccess &&
    requestedTaskBelongsToTeam
      ? requestedTaskId
      : null) ??
    fallbackPanelTaskId;
  const handleSelectPanelTask = useCallback(
    (taskId: string) => {
      setPickedTaskId(taskId);
      // /chat 是唯一聊天页；旧 /teams/:id/session 现在只是重定向，且会丢掉 ?task=，
      // 在 /chat 里切任务必须把 c + task 一起带上，否则会来回重定向/页面异常。
      const target = pathname.startsWith("/chat")
        ? `/chat?c=${encodeURIComponent(`group:${teamId}`)}&task=${encodeURIComponent(taskId)}`
        : `/teams/${teamId}/session?task=${encodeURIComponent(taskId)}`;
      router.replace(target, { scroll: false });
    },
    [pathname, router, teamId],
  );
  const panelTaskQuery = useQuery({
    queryKey: ["task", effectivePanelTaskId],
    queryFn: () => api.get<TaskDetail>(`/tasks/${effectivePanelTaskId}`),
    enabled: !!effectivePanelTaskId && !!user?.id,
  });
  const panelTask = panelTaskQuery.data ?? null;
  /** 面板聚焦任务活跃判据（群聊 pinned taskId / 任务列表“查看详情”以此为准）。 */
  const panelTaskActive =
    !!panelTask &&
    (panelTask.status === "in_progress" || panelTask.status === "blocked");
  const taskParamError =
    requestedTaskParam === null
      ? null
      : !isTaskParam(requestedTaskParam)
        ? "任务参数无效，已显示最近进行中任务"
        : requestedTaskQuery.isError
          ? "任务参数无效，已显示最近进行中任务"
          : requestedTaskQuery.isSuccess && !requestedTaskBelongsToTeam
            ? "该任务不属于当前团队，已显示最近进行中任务"
            : null;

  /* ---------- 群聊频道 ---------- */
  const channelsQuery = useQuery({
    queryKey: ["channels", "team_group", teamId],
    queryFn: () =>
      api.get<{ items: ChannelItem[]; total: number }>("/channels", {
        query: { teamId },
      }),
    enabled: !!teamId && !!user?.id,
  });
  const channel = useMemo(() => {
    const items = channelsQuery.data?.items ?? [];
    const teamGroup = items.find(
      (c) => c.type === "team_group" && (c.teamId ?? null) === teamId,
    );
    if (teamGroup) return teamGroup;
    if (items.length === 1) return items[0];
    return items.find((c) => (c.teamId ?? null) === teamId) ?? items[0] ?? null;
  }, [channelsQuery.data, teamId]);
  const channelId = channel?.id ?? "";
  /** 席位 → 团队私聊频道：成员过程视图的 SSE 增量发在私聊频道，需要映射回成员历史缓存。 */
  const privateChannelIdBySeat = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of channelsQuery.data?.items ?? []) {
      if (item.type === "private" && item.teamMemberId) {
        map.set(item.teamMemberId, item.id);
      }
    }
    return map;
  }, [channelsQuery.data]);

  /* ---------- 私聊 Tabs（teamMember 维度） ---------- */
  const [activeTab, setActiveTab] = useState<string>("group");
  const [privateChannelMap, setPrivateChannelMap] = useState<
    Map<string, string>
  >(new Map());
  const [dmError, setDmError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const activePrivateId = activeTab.startsWith("private:")
    ? activeTab.slice(8)
    : null;
  const isGroupTab = activeTab === "group";
  /** 当前可见频道：群聊 Tab 为群频道，私聊 Tab 为选中私聊频道（滚动门控 / delta 补拉的唯一判据）。 */
  const visibleChannelId = isGroupTab ? channelId : activePrivateId;

  /* ---------- 群聊历史整理（管理员，物理删除） ---------- */
  const organizing = organizeMode ?? false;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [organizeError, setOrganizeError] = useState<string | null>(null);
  const [confirmDeleteSelected, setConfirmDeleteSelected] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  useEffect(() => {
    if (!organizing) {
      setSelectedIds(new Set());
      setOrganizeError(null);
      setConfirmDeleteSelected(false);
      setConfirmClearAll(false);
    }
  }, [organizing]);

  const dropMessagesFromCache = (ids: Set<string>) => {
    if (ids.size === 0) return;
    for (const key of [
      ["channel", channelId, "messages"],
      ["channel", visibleChannelId, "messages"],
    ]) {
      queryClient.setQueryData<{ items: RealtimeChatMessage[] }>(key, (old) => {
        if (!old?.items) return old;
        return { ...old, items: old.items.filter((m) => !ids.has(m.id)) };
      });
    }
  };

  const deleteSelectedMut = useMutation({
    mutationFn: () => messagesApi.deleteMany([...selectedIds]),
    onSuccess: (res) => {
      dropMessagesFromCache(selectedIds);
      setSelectedIds(new Set());
      setOrganizeError(null);
      setConfirmDeleteSelected(false);
      setNotice({ kind: "success", text: `已删除 ${res.deleted} 条消息` });
      void queryClient.invalidateQueries({
        queryKey: ["channel", channelId, "messages"],
      });
    },
    onError: (err) => {
      setConfirmDeleteSelected(false);
      setOrganizeError(isApiError(err) ? err.message : "删除失败");
    },
  });

  /** 清空整个群聊历史：消息 + 该团队各 Agent 在 vteam 的会话（只删不建、不动私聊）。 */
  const clearAllMut = useMutation({
    mutationFn: () => messagesApi.clearAll(channelId),
    onSuccess: (res) => {
      setSelectedIds(new Set());
      setConfirmClearAll(false);
      setOrganizeError(null);
      setNotice({
        kind: "success",
        text: `已清空：${res.messages} 条消息、${res.sessions} 个 Agent 会话`,
      });
      for (const key of [
        ["channel", channelId, "messages"],
        ["channel", visibleChannelId, "messages"],
      ]) {
        queryClient.setQueryData<{ items: RealtimeChatMessage[] }>(
          key,
          (old) => (old ? { ...old, items: [], nextCursor: null } : old),
        );
      }
      void queryClient.invalidateQueries({
        queryKey: ["channel", channelId, "messages"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["channel", channelId, "member-history"],
      });
      onOrganizeModeChange?.(false);
    },
    onError: (err) => {
      setConfirmClearAll(false);
      setOrganizeError(isApiError(err) ? err.message : "清空失败");
    },
  });

  /* ---------- 消息历史 ---------- */
  const messagesQuery = useQuery({
    queryKey: ["channel", channelId, "messages"],
    queryFn: () =>
      api.get<MessagesResponse>(`/channels/${channelId}/messages`, {
        query: { limit: 50 },
      }),
    enabled: !!channelId && !!user?.id && isGroupTab,
    refetchInterval: 30_000,
  });
  /**
   * 群聊态选中某成员时，切换数据源到「该成员的完整会话历史」（含 reasoning/tool），
   * 与私聊页同源同渲染；未选中则保持群聊消息列表。
   */
  const isMemberView = isGroupTab && !!filterMemberId;

  /**
   * 「点成员看其完整过程」数据源（群聊态 + 已选中某个成员）。
   *
   * 为什么不能复用群聊消息：群聊 `/channels/:id/messages` 是平台消息表投影，
   * 只有 text + 已落库 parts，**拿不到该成员完整的 reasoning / tool 调用过程**；
   * 私聊页之所以能看到思考与工具卡片，是因为它走 `/session-history`（直读 serve 会话）。
   * 因此选中成员时改为向同一端点要「该席位的会话历史」，与私聊完全同源同渲染。
   *
   * 取消选中（回到「全部」）→ 自动退回群聊消息列表。
   */
  const memberHistoryQuery = useQuery({
    queryKey: ["channel", channelId, "member-history", filterMemberId],
    queryFn: async (): Promise<MessagesWithSource> => {
      if (!channelId || !filterMemberId) {
        return { items: [], nextCursor: null };
      }
      const res = await api.get<{
        items: RealtimeChatMessage[];
        nextCursor: string | null;
        source?: SessionHistorySource;
      }>(`/channels/${channelId}/session-history`, {
        query: { limit: 50, teamMemberId: filterMemberId },
      });
      return {
        items: res.items,
        nextCursor: res.nextCursor ?? null,
        ...(res.source ? { source: res.source } : {}),
      };
    },
    enabled: !!channelId && !!filterMemberId && !!user?.id && isGroupTab,
    refetchInterval: 30_000,
  });
  const privateMessagesQuery = useQuery({
    queryKey: ["channel", activePrivateId, "messages"],
    queryFn: async (): Promise<MessagesWithSource> => {
      if (!activePrivateId) return { items: [], nextCursor: null };
      try {
        // ⚠️ 必须带分页：不带 limit 时服务端会把整个会话历史（含全部 tool/reasoning
        // parts）一次性返回 —— 实测单频道 2391 条 / 14.6MB / 31.9s，切一次私聊卡半分钟。
        // 带 limit=50 后服务端只取最近窗口（worker 侧同样按 limit 拉），并返回
        // nextCursor 供「加载更多」；更老的历史走平台 messages 表分页。
        const res = await api.get<{
          items: RealtimeChatMessage[];
          nextCursor: string | null;
          source?: SessionHistorySource;
        }>(`/channels/${activePrivateId}/session-history`, {
          query: { limit: 50 },
        });
        return {
          items: res.items,
          nextCursor: res.nextCursor ?? null,
          ...(res.source ? { source: res.source } : {}),
        };
      } catch (e) {
        console.error("[TeamSession] session-history fallback to messages", {
          channelId: activePrivateId,
          error: e,
        });
        return api.get<MessagesWithSource>(
          `/channels/${activePrivateId}/messages`,
          { query: { limit: 50 } },
        );
      }
    },
    enabled: !!activePrivateId && !!user?.id,
    // C2 轮询兜底：SSE 断连 / delta 丢失时私聊仍能拉齐。
    // 由 30s 放宽到 60s：分页前每次轮询要拉 14MB/30 秒级，现在虽已降到 ~1MB/2s，
    // 但活跃聊天仍会每 30s 打一次 worker 会话窗口；SSE 是主路径，兜底不必这么密。
    refetchInterval: 60_000,
  });

  /**
   * 产出物 → 文档站 slug 解析器（2026-11-20）。
   *
   * 让**消息里的产出物附件**点击后进完整文档站（`/docs/:taskId?doc=<slug>`），
   * 与右侧附件清单完全同一个界面 —— 此前消息附件走的是独立简陋预览页
   * `/docs/file?url=`，同一份文件两套体验，且简陋页没有返回链路。
   *
   * slug 必须前端算：`docIdFor(title, id, all)` 带**同名去重**（依赖该任务全部产出物），
   * 服务端两参数版本算不出同样的值。这里按 taskId 走 react-query 缓存
   * （同一任务只拉一次；附件少的场景开销可忽略）。
   */
  const resolveArtifactDoc = useCallback(
    (artifactId: string, taskId: string): string | null => {
      const readItems = (id: string) =>
        (queryClient.getQueryData<ArtifactsResponse>(["task", id, "artifacts"])
          ?.items ?? []) as { id: string; title: string }[];

      // 先读该附件所属任务的缓存；未命中再读当前面板任务（消息常属于当前任务）
      let items = readItems(taskId);
      if (items.length === 0 && effectivePanelTaskId) {
        items = readItems(effectivePanelTaskId);
      }
      const target = items.find((a) => a.id === artifactId);
      console.log("[DBG resolveArtifactDoc]", {
        artifactId,
        taskId,
        panelTask: effectivePanelTaskId,
        itemCount: items.length,
        found: !!target,
      });
      if (!target) {
        /**
         * 两个缓存都没有 → 预取（不阻塞渲染）。
         *
         * 回退旧预览页会带来一个很差的体验：首次点开看到简陋页，刷新后才"变好"。
         * 所以这里**先预取**，同时返回 null 让链接暂用旧路径；由于列表查询
         * refetchInterval=30s 且预取会立刻完成，实际几乎观察不到。
         */
        void queryClient
          .fetchQuery({
            queryKey: ["task", taskId, "artifacts"],
            queryFn: () =>
              api.get<ArtifactsResponse>(`/tasks/${taskId}/artifacts`, {
                query: { pageSize: 50 },
              }),
          })
          .catch(() => undefined);
        return null;
      }
      return docIdFor(target.title, target.id, items);
    },
    [queryClient, effectivePanelTaskId],
  );

  /**
   * 普通附件（无产出物归属）的兜底入口（2026-11-20）：指向**该团队的文档站**，
   * 而不是独立的 `/docs/file?url=` 简陋页。
   *
   * 用户反馈：从消息点文件和从右侧附件清单点文件，打开的界面不一致，且简陋页
   * 返回链路也不对。统一到文档站后，两个入口是同一套界面、同一条返回路径。
   * 文档站无对应文档时至少能看到该团队全部产出物，比孤立预览页有用。
   */
  const fallbackDocsHref = teamId
    ? `/docs?teamId=${encodeURIComponent(teamId)}`
    : null;

  /* ---------- 当前任务派生查询（三 Tab 数据源） ---------- */
  // 切换聚焦任务时重置产出物筛选/排序
  useEffect(() => {
    setArtifactFilters({ ...DEFAULT_TASK_ARTIFACT_FILTERS });
  }, [effectivePanelTaskId]);

  const artifactsQuery = useQuery({
    queryKey: [
      "task",
      effectivePanelTaskId,
      "artifacts",
      artifactFilters.docType,
      artifactFilters.accepted,
      artifactFilters.sortBy,
      artifactFilters.sortOrder,
    ],
    queryFn: () =>
      api.get<ArtifactsResponse>(`/tasks/${effectivePanelTaskId}/artifacts`, {
        query: {
          pageSize: 50,
          ...(artifactFilters.docType !== "all"
            ? { fileType: artifactFilters.docType }
            : {}),
          ...(artifactFilters.accepted !== "all"
            ? { accepted: artifactFilters.accepted }
            : {}),
          sortBy: artifactFilters.sortBy,
          sortOrder: artifactFilters.sortOrder,
        },
      }),
    enabled: !!effectivePanelTaskId && !!user?.id,
    refetchInterval: 30_000,
  });

  // 切换聚焦任务时重置 Issue 筛选/排序，避免跨任务沿用旧条件
  useEffect(() => {
    setIssueFilters({ ...DEFAULT_TASK_ISSUE_FILTERS });
  }, [effectivePanelTaskId]);

  const issuesQuery = useQuery({
    queryKey: [
      "task-issues",
      effectivePanelTaskId,
      issueFilters.status,
      issueFilters.priority,
      issueFilters.sortBy,
      issueFilters.sortOrder,
    ],
    queryFn: () =>
      api.get("/issues", {
        query: {
          taskId: effectivePanelTaskId!,
          page: 1,
          pageSize: 100,
          ...(issueFilters.status !== "all"
            ? { status: issueFilters.status }
            : {}),
          ...(issueFilters.priority !== "all"
            ? { priority: issueFilters.priority }
            : {}),
          sortBy: issueFilters.sortBy,
          sortOrder: issueFilters.sortOrder,
        },
      }),
    enabled: !!effectivePanelTaskId && !!user?.id,
    refetchInterval: 30_000,
  });

  /* ---------- 添加实例选项 ---------- */
  const agentsQuery = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get<AgentsResponse>("/agents"),
    enabled: !!user?.id,
  });

  /* ---------- 提问补拉 ---------- */
  /* 团队会话的 pending 行 taskId=''（按会话归属团队），无当前任务时必须改传 teamId 查询，
     否则纯团队聊天下刷新后弹窗无法恢复（SSE 仅实时一帧，断线/刷新即丢）。 */
  const questionsQuery = useQuery({
    queryKey: ["questions", effectivePanelTaskId ?? teamId, "pending"],
    queryFn: () =>
      api.get<SessionQuestionData[]>(`/questions`, {
        query: effectivePanelTaskId
          ? { taskId: effectivePanelTaskId, status: "pending" }
          : { teamId, status: "pending" },
      }),
    enabled: (!!effectivePanelTaskId || !!teamId) && !!user?.id,
  });
  useEffect(() => {
    const pending = questionsQuery.data;
    if (!pending || pending.length === 0) return;
    // 取**非托管** pending（托管项由主 Agent 路由，前端不弹）——
    // 盲取 [0] 会让托管项挡住后面可直接处理的权限/问题/敏感输入。
    const actionable = pending.filter((p) => !p.managedMode);
    if (actionable.length === 0) return;
    setQuestionQueue((prev) => {
      const known = new Set(prev.map((q) => q.id));
      const added = actionable.filter((p) => !known.has(p.id));
      return added.length === 0 ? prev : [...prev, ...added];
    });
  }, [questionsQuery.data]);

  const teamAgentMembers = useMemo(() => {
    const instances = panelTask?.instances ?? [];
    if (instances.length > 0) return taskInstancesToSessionAgents(instances);
    return (team?.members ?? []).map((m: TeamMemberDto) => {
      const role =
        m.agent?.role && (ROLE_KEYS as readonly string[]).includes(m.agent.role)
          ? (m.agent.role as RoleKey)
          : (toRole(m.agentId) ?? "developer");
      const isMain =
        !!team?.mainAgentMemberId && team.mainAgentMemberId === m.id;
      return {
        id: m.agentId,
        instanceId: m.id,
        name: m.alias ?? m.agent?.name ?? m.agentId,
        role,
        seq: m.seq,
        main: isMain,
        enabled: true,
        overrideModelId: m.overrideModelId ?? null,
        preferredWorkerId: m.preferredWorkerId ?? null,
        currentWorkerId: m.currentWorkerId ?? null,
      };
    });
  }, [panelTask, team]);

  const panelAgentMembers = useMemo(() => {
    const instances = panelTask?.instances ?? [];
    return instances.length > 0
      ? taskInstancesToSessionAgents(instances)
      : teamAgentMembers;
  }, [panelTask, teamAgentMembers]);

  const agentMap = useMemo(() => {
    const map = new Map<string, { name: string; role: RoleKey }>();
    for (const a of teamAgentMembers) {
      if (!map.has(a.id)) map.set(a.id, { name: a.name, role: a.role });
    }
    return map;
  }, [teamAgentMembers]);
  const instanceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of teamAgentMembers) {
      if (a.instanceId) map.set(a.instanceId, a.name);
    }
    return map;
  }, [teamAgentMembers]);
  // 团队成员 id（tmm_）→ 别名/角色：worker 回执消息 senderId 可能直接是 teamMemberId，
  // agentMap（agentId 维度）与 instanceNameById（任务实例维度）都命中不到时兜底
  const teamMemberById = useMemo(() => {
    const map = new Map<string, { name: string; role: RoleKey }>();
    for (const m of team?.members ?? []) {
      const role =
        m.agent?.role && (ROLE_KEYS as readonly string[]).includes(m.agent.role)
          ? (m.agent.role as RoleKey)
          : (toRole(m.agentId) ?? "developer");
      map.set(m.id, { name: m.alias ?? m.agent?.name ?? m.agentId, role });
    }
    return map;
  }, [team]);

  // loading key 归一化（stuck-"操作中" 修复）：同一 agent 有三路 key 形式——任务实例 id
  // （ta_，teamAgentMembers.instanceId）、agentId（a_，teamAgentMembers.id）、团队成员 id（tmm_，
  // team.members.id）。起工事件（常带 bare agentId）与终结事件（agent 回复按 senderInstanceId、
  // status 带 instanceId）可能各执一端，精确单 key 删除会留下永久 "操作中"。
  // 约定：写固定 canonical（instanceId ?? agentId），删则展开全量移除；
  // 10min 无更新兜底见下方 LOADING_STALE_MS interval。
  const agentKeysFor = useCallback(
    (payload: { instanceId?: string | null; agentId?: string | null }) => {
      const seeds = [payload.instanceId, payload.agentId].filter(
        (k): k is string => !!k,
      );
      const out = new Set<string>(seeds);
      for (const key of seeds) {
        for (const a of teamAgentMembers) {
          if (a.id === key || (a.instanceId ?? a.id) === key) {
            out.add(a.id);
            out.add(a.instanceId ?? a.id);
          }
        }
        for (const m of team?.members ?? []) {
          if (m.id === key || m.agentId === key) {
            out.add(m.id);
            out.add(m.agentId);
          }
        }
      }
      return out;
    },
    [teamAgentMembers, team],
  );

  /**
   * pending `secret_input` question 的「同会话」身份键（工具卡 awaiting-input 的唯一派生源，
   * sensitive-command-tool todo 8）。
   *
   * 相关性口径：question 只带 `sessionId`/`agentId`，而消息 DTO 只带 `senderId`/`senderInstanceId`
   * （没有 sessionId），所以「同一 session」在客户端只能落到**该会话的身份键**上判定——
   * 以 `question.agentId`（= 被阻塞会话的 agent，server `secretCommand` 传入）为主键，
   * 经 `agentKeysFor` 展开成 agentId / 任务实例 id / 团队成员 id 三种别名；
   * `sessionId` 仅在能反查到任务实例且该实例 agentId 一致时补一个实例别名
   * （server 该字段落的是任务主 Agent 会话，直接采信会把别的会话误点亮）。
   *
   * 清除时机全在数据源：question resolve/reject/expire 出队（SSE `resolved` / reply 成功 /
   * 410 静默关闭 / GET 补拉不再返回 pending）→ 集合即空，卡片回落 running；
   * tool part 落终态则由 MsgParts 侧 `status === "running"` 门控自然不命中。
   * 只收 `kind === 'secret_input'` 且 `status === 'pending'` 的条目，托管项在入队时已被过滤。
   */
  const pendingSecretKeys = useMemo(() => {
    const keys = new Set<string>();
    const pending = questionQueue.filter(
      (q) =>
        q.kind === "secret_input" &&
        !q.managedMode &&
        (!q.status || q.status === "pending"),
    );
    if (pending.length === 0) return keys;
    const instBySession = new Map<string, TaskInstance>();
    for (const inst of panelTask?.instances ?? []) {
      if (inst.sessionId) instBySession.set(inst.sessionId, inst);
    }
    for (const q of pending) {
      const inst = q.sessionId ? instBySession.get(q.sessionId) : undefined;
      const agentId = q.agentId || inst?.agentId || "";
      const instanceId =
        inst && (!agentId || inst.agentId === agentId) ? inst.id : null;
      for (const key of agentKeysFor({ instanceId, agentId: agentId || null }))
        keys.add(key);
    }
    return keys;
  }, [questionQueue, panelTask, agentKeysFor]);

  /** 该消息发送方是否命中 pending secret_input 会话（空键集合恒 false，不产生额外渲染）。 */
  const secretAwaitingFor = useCallback(
    (senderId?: string | null, senderInstanceId?: string | null) =>
      pendingSecretKeys.has(senderId ?? "") ||
      pendingSecretKeys.has(senderInstanceId ?? ""),
    [pendingSecretKeys],
  );
  // loading 全量删除（含 loadingSeenRef 同步清理；key 不存在时返回原引用，不触发重渲染）。
  const removeLoadingKeys = useCallback((keys: Iterable<string>) => {
    const list = [...keys];
    for (const k of list) delete loadingSeenRef.current[k];
    setLoadingByAgent((prev) => {
      let next: Record<string, string> | null = null;
      for (const k of list) {
        if (k in prev) {
          if (!next) next = { ...prev };
          delete next[k];
        }
      }
      return next ?? prev;
    });
  }, []);
  // Staleness 兜底（单 interval 实现，60s 扫一次）：任何终结事件都丢了、key 形式出新花样时，
  // 超过 LOADING_STALE_MS 无更新的 loading 条目在此被丢弃，"操作中" 最多再挂 10 分钟。
  // 正常路径（终结事件全量删除）不受影响；spinner/红点/loadingLabel 语义零改动。
  const LOADING_STALE_MS = 10 * 60 * 1000;
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setLoadingByAgent((prev) => {
        let next: Record<string, string> | null = null;
        for (const k of Object.keys(prev)) {
          if (now - (loadingSeenRef.current[k] ?? 0) > LOADING_STALE_MS) {
            if (!next) next = { ...prev };
            delete next[k];
            delete loadingSeenRef.current[k];
          }
        }
        return next ?? prev;
      });
    }, 60_000);
    return () => clearInterval(timer);
  }, [LOADING_STALE_MS]);

  // loading/state 事件 key 可能是 agentId（多实例 fan-out 到各 Tab 键），清掉对应红点（working 态用 spinner 展示，不与红点叠加）。
  const clearUnreadForStateKey = useCallback(
    (stateKey: string) => {
      setUnreadByInstance((prev) => {
        const targets = new Set<string>([stateKey]);
        for (const a of teamAgentMembers) {
          if (a.id === stateKey) targets.add(a.instanceId ?? a.id);
        }
        let next: Record<string, true> | null = null;
        for (const t of targets) {
          if (t in prev) {
            if (!next) next = { ...prev };
            delete next[t];
          }
        }
        return next ?? prev;
      });
    },
    [teamAgentMembers],
  );

  const handlePrivateTab = useCallback(
    async (instanceId: string) => {
      // 切到该 Tab 即视为已读：先清红点（即使后续建频道失败，已读语义仍成立；重渲染不恢复）。
      setUnreadByInstance((prev) => {
        if (!(instanceId in prev)) return prev;
        const next = { ...prev };
        delete next[instanceId];
        return next;
      });
      if (!user?.id) return;
      const cached = privateChannelMap.get(instanceId);
      if (cached) {
        setActiveTab(`private:${cached}`);
        return;
      }
      // 实例 id → 团队成员 id：任务实例（ta_）按 agentId+seq 匹配 team.members，
      // 团队成员来源时 id 本身即 tmm_ 可直接用
      const member = teamAgentMembers.find(
        (a) => (a.instanceId ?? a.id) === instanceId,
      );
      const directTmm = instanceId.startsWith("tmm_") ? instanceId : null;
      const matched =
        directTmm ??
        team?.members.find(
          (m) => m.agentId === member?.id && m.seq === member?.seq,
        )?.id ??
        team?.members.find((m) => m.agentId === member?.id)?.id ??
        instanceId;
      try {
        const ch = await api.post<{ id: string }>("/dm-channels", {
          teamId,
          teamMemberId: matched,
        });
        setPrivateChannelMap((prev) => {
          const next = new Map(prev);
          next.set(instanceId, ch.id);
          return next;
        });
        setActiveTab(`private:${ch.id}`);
        setDmError(null);
      } catch (e) {
        console.error("[TeamSession] create dm channel failed", {
          teamId,
          instanceId,
          teamMemberId: matched,
          error: e,
        });
        setDmError(isApiError(e) ? e.message : "发起私聊失败");
      }
    },
    [privateChannelMap, teamId, team, teamAgentMembers, user?.id],
  );

  /** /chat 私聊态：按平台成员 id 自动切到其私聊 Tab（优先复用既有频道）。 */
  const forcedPrivateRef = useRef<string | null>(null);
  useEffect(() => {
    if (!privateMemberId) {
      forcedPrivateRef.current = null;
      return;
    }
    if (forcedPrivateRef.current === privateMemberId) return;
    const seat = (team?.members ?? []).find(
      (m) =>
        (m as unknown as { memberId?: string | null }).memberId ===
        privateMemberId,
    );
    if (!seat) return;
    const bySeat = privateChannelMap.get(seat.id);
    if (bySeat) {
      forcedPrivateRef.current = privateMemberId;
      setActiveTab(`private:${bySeat}`);
      return;
    }
    forcedPrivateRef.current = privateMemberId;
    void handlePrivateTab(seat.id);
  }, [privateMemberId, team?.members, privateChannelMap, handlePrivateTab]);

  const mentionable: MentionableAgent[] = useMemo(
    () =>
      (isGroupTab ? teamAgentMembers : [])
        .filter((a) => (a as { enabled?: boolean | null }).enabled !== false)
        .map((a) => ({
          id: a.id,
          agentId: a.id,
          instanceId: a.instanceId,
          name: a.name,
          role: a.role,
        })),
    [teamAgentMembers, isGroupTab],
  );
  const issueModalAgents = useMemo(
    () =>
      (panelTask?.instances ?? []).map((i) => ({
        id: i.id,
        name: i.alias ?? i.name,
        role: i.role,
      })),
    [panelTask],
  );

  const nameByStateKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of teamAgentMembers) {
      map.set(a.instanceId ?? a.id, a.name);
      map.set(a.id, a.name);
    }
    // loading/session 事件 key 可能是团队成员 id（tmm_），一并建别名映射
    for (const m of team?.members ?? []) {
      map.set(m.id, m.alias ?? m.agent?.name ?? m.agentId);
    }
    return map;
  }, [teamAgentMembers, team]);
  const stateName = useCallback(
    (key: string) => nameByStateKey.get(key) ?? key,
    [nameByStateKey],
  );
  /**
   * 本团队已知的状态键集合（实例 id tmm_/ta_ + agentId）。
   * 只用于**过滤**展示：sessionByAgent / loadingByAgent 里任何不属于本团队的键都不许
   * 出现在文案里（2026-11-10 缺陷：A 群页脚出现 B 群席位 tmm_… 的「会话运行中」）。
   */
  const knownStateKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const a of teamAgentMembers) {
      keys.add(a.instanceId ?? a.id);
      keys.add(a.id);
    }
    for (const m of team?.members ?? []) keys.add(m.id);
    return keys;
  }, [teamAgentMembers, team]);

  const loadingAgentIds = useMemo(
    () => new Set(Object.keys(loadingByAgent)),
    [loadingByAgent],
  );
  const loadingLabel = useMemo(() => {
    // 同一道团队边界：只展示本团队的状态键（见 knownStateKeys 注释）
    const entries = Object.entries(loadingByAgent).filter(([key]) =>
      knownStateKeys.has(key),
    );
    if (entries.length === 0) return null;
    const [agentId, phase] = entries[0];
    const name = stateName(agentId);
    return phase === "operating" ? `${name} 操作中` : `${name} 思考中`;
  }, [loadingByAgent, stateName, knownStateKeys]);
  const errorLabel = useMemo<{
    kind: "retry" | "quota" | "failed";
    detail: string;
  } | null>(() => {
    const entries = Object.entries(errorByAgent);
    if (entries.length === 0) return null;
    const [agentId, detail] = entries[0];
    const name = stateName(agentId);
    const errorType = errorTypeByAgent[agentId];
    const kind =
      errorType === "quota_exceeded" || errorType === "auth_failed"
        ? "quota"
        : errorType === "model_busy"
          ? "retry"
          : "failed";
    const action = errorType === "dispatch_failed" ? "消息未送达" : "处理失败";
    return { kind, detail: `${name} ${action}：${detail}` };
  }, [errorByAgent, errorTypeByAgent, stateName]);
  /**
   * 本团队已知的状态键集合（实例 id tmm_/ta_ + agentId）。
   * 只用于**过滤**展示：sessionByAgent 里任何不属于本团队的键都不许出现在文案里
   * （2026-11-10 缺陷：A 群页脚出现 B 群席位 tmm_… 的「会话运行中」）。
   */
  const sessionLabel = useMemo(() => {
    const entries = Object.entries(sessionByAgent).filter(
      ([agentId, status]) =>
        (status === "active" || status === "running") &&
        !(agentId in loadingByAgent) &&
        // 团队边界：不属于本团队的席位/agent 键一律不展示
        knownStateKeys.has(agentId),
    );
    if (entries.length === 0) return null;
    return `${stateName(entries[0][0])} 会话运行中`;
  }, [sessionByAgent, loadingByAgent, stateName, knownStateKeys]);
  /**
   * 底部状态同源收口（/chat 群聊）：
   * - 是否「运行中」与成员身份完全取自父级 seatPresenceById 派生的 sharedRunningSeats；
   * - SSE loadingByAgent 只叠加当前阶段文案（思考中/操作中），不再单独决定显隐；
   * - 未传 sharedRunningSeats 的旧入口（如 /teams/:id/session）保持原 sessionByAgent 回退。
   */
  const sharedStatus = useMemo(() => {
    if (sharedRunningSeats === undefined && sharedBackgroundSeats === undefined)
      return null;
    const running = sharedRunningSeats?.[0];
    if (running) {
      let phase: string | undefined;
      for (const key of [running.teamMemberId, running.agentId]) {
        if (key && key in loadingByAgent) {
          phase = loadingByAgent[key];
          break;
        }
      }
      if (phase) {
        return {
          loadingLabel: `${running.label} ${phase === "operating" ? "操作中" : "思考中"}`,
          sessionLabel: null as string | null,
        };
      }
      return {
        loadingLabel: null as string | null,
        sessionLabel: `${running.label} 会话运行中`,
      };
    }
    const bg = sharedBackgroundSeats?.[0];
    if (bg) {
      return {
        loadingLabel: null as string | null,
        sessionLabel: `${bg.label} 后台任务运行中${bg.count > 1 ? `（${bg.count}）` : ""}`,
      };
    }
    return {
      loadingLabel: null as string | null,
      sessionLabel: null as string | null,
    };
  }, [sharedRunningSeats, sharedBackgroundSeats, loadingByAgent]);
  const useSharedStatus =
    sharedRunningSeats !== undefined || sharedBackgroundSeats !== undefined;
  const effectiveLoadingLabel = useSharedStatus
    ? (sharedStatus?.loadingLabel ?? null)
    : loadingLabel;
  const effectiveSessionLabel = useSharedStatus
    ? (sharedStatus?.sessionLabel ?? null)
    : sessionLabel;

  /* ---------- 会话状态初始快照 ---------- */
  const sessionSeedRef = useRef(false);
  useEffect(() => {
    if (!panelTask?.instances?.length || sessionSeedRef.current) return;
    sessionSeedRef.current = true;
    setSessionByAgent((prev) => {
      let next: Record<string, string> | null = null;
      for (const inst of panelTask.instances) {
        if (inst.sessionStatus && !(inst.id in prev)) {
          if (!next) next = { ...prev };
          next[inst.id] = inst.sessionStatus;
        }
      }
      return next ?? prev;
    });
    for (const inst of panelTask.instances) {
      if (inst.sessionId) {
        rememberSession(inst.sessionId, inst.agentId, inst.id);
      }
    }
  }, [panelTask, rememberSession]);

  /* ---------- 实时（team + channel + task + global） ---------- */
  // 初次加载/切换 Tab 时滚到底；加载更多（头部插入历史）不打断阅读位置
  const bottomTabRef = useRef<string | null>(null);
  useEffect(() => {
    /**
     * key 必须包含**成员视角**：切到某成员时数据源从群聊消息换成该成员会话历史
     * （memberHistoryQuery），但 isGroupTab/channelId 不变 —— 旧 key 因此恒等，
     * effect 直接 return，列表停在原位（用户实测：点成员后滚动条停在中部，
     * 需要手动拖到底才能看到最新一条）。
     */
    const key = isMemberView
      ? `member:${channelId}:${filterMemberId ?? ""}`
      : isGroupTab
        ? `group:${channelId}`
        : `private:${activePrivateId ?? ""}`;
    const items = isMemberView
      ? (memberHistoryQuery.data?.items ?? [])
      : isGroupTab
        ? (messagesQuery.data?.items ?? [])
        : (privateMessagesQuery.data?.items ?? []);
    if (items.length === 0 || !listRef.current) return;
    if (bottomTabRef.current === key) return;
    bottomTabRef.current = key;
    stickToBottomRef.current = true;
    const el = listRef.current;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
      setTimeout(() => {
        el.scrollTop = el.scrollHeight;
      }, 150);
    });
  }, [
    isMemberView,
    filterMemberId,
    isGroupTab,
    channelId,
    activePrivateId,
    memberHistoryQuery.data,
    messagesQuery.data,
    privateMessagesQuery.data,
  ]);

  const invalidateTaskCaches = useCallback(
    (taskId: string) => {
      queryClient.invalidateQueries({
        queryKey: ["task", taskId],
        exact: true,
      });
      queryClient.invalidateQueries({
        queryKey: ["task", taskId, "artifacts"],
        exact: true,
      });
      queryClient.invalidateQueries({
        queryKey: ["task-issues", taskId],
      });
      queryClient.invalidateQueries({
        queryKey: ["questions", taskId, "pending"],
        exact: true,
      });
    },
    [queryClient],
  );

  const invalidateRouteTeamCaches = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["team", teamId], exact: true });
    queryClient.invalidateQueries({
      queryKey: ["team-tasks", teamId],
      exact: true,
    });
  }, [queryClient, teamId]);

  const scrollToBottom = useCallback((force = false) => {
    const el = listRef.current;
    if (!el) return;
    if (!force && !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  /**
   * 局部展开（思考/工具/过程组）不会产生消息或 SSE delta，但会改变消息项高度。
   * 观察列表直属消息项的尺寸：仍贴底时跟随新底部，用户上翻后保持阅读位置。
   * 不观察滚动容器自身——它的 clientHeight 不变，ResizeObserver 不会因内容增高触发。
   *
   * 观察器实例常驻（只建一次），避免 SSE 每帧产生新 items 数组时 disconnect +
   * 全量 re-observe 所有消息节点；新增/移除的子节点由下方 diff effect 增量同步。
   */
  const listResizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedListChildrenRef = useRef<Set<Element>>(new Set());
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    let frame: number | null = null;
    const followContentGrowth = (): void => {
      if (!stickToBottomRef.current) return;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        if (listRef.current) scrollToBottom();
      });
    };
    const observer = new ResizeObserver(followContentGrowth);
    const observed = observedListChildrenRef.current;
    observed.clear();
    listResizeObserverRef.current = observer;
    return () => {
      observer.disconnect();
      observed.clear();
      listResizeObserverRef.current = null;
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollToBottom]);

  useEffect(() => {
    const el = listRef.current;
    const observer = listResizeObserverRef.current;
    if (!el || !observer) return;
    const observed = observedListChildrenRef.current;
    const current = new Set(Array.from(el.children));
    for (const child of observed) {
      if (!current.has(child)) {
        observer.unobserve(child);
        observed.delete(child);
      }
    }
    for (const child of current) {
      if (!observed.has(child)) {
        observer.observe(child);
        observed.add(child);
      }
    }
  }, [
    isMemberView,
    filterMemberId,
    isGroupTab,
    channelId,
    activePrivateId,
    memberHistoryQuery.data?.items,
    messagesQuery.data?.items,
    privateMessagesQuery.data?.items,
  ]);

  /**
   * DM 未读红点：agent 新输出落到某私聊频道（非群聊频道）且该 Tab 未激活 → 标记未读；
   * 当前正打开的 Tab 不标（用户已在看）。loading 收敛后红点接替 spinner（见 Tab 渲染互斥）。
   * onMessage / onMessagePartDelta 共用，保证其他频道事件的未读/状态收敛不因滚动门控丢失。
   */
  const markUnreadForChannel = useCallback(
    (m: {
      channelId: string;
      senderId?: string | null;
      senderInstanceId?: string | null;
    }) => {
      const chId = m.channelId;
      if (!chId || chId === channelId) return;
      let instKey: string | null = null;
      for (const [k, v] of privateChannelMap.entries()) {
        if (v === chId) {
          instKey = k;
          break;
        }
      }
      if (!instKey) {
        const senderInst = m.senderInstanceId ?? null;
        const hit = teamAgentMembers.find(
          (a) =>
            (senderInst && (a.instanceId ?? a.id) === senderInst) ||
            a.id === m.senderId ||
            (a.instanceId ?? a.id) === m.senderId,
        );
        instKey = hit ? (hit.instanceId ?? hit.id) : null;
      }
      if (!instKey || chId === activePrivateId) return;
      const markKey = instKey;
      setUnreadByInstance((prev) =>
        prev[markKey] ? prev : { ...prev, [markKey]: true },
      );
    },
    [channelId, privateChannelMap, teamAgentMembers, activePrivateId],
  );

  /** C2 空缓存补拉去重：每个私聊频道一次；切换私聊 Tab 后允许再补。 */
  const deltaRefetchChannelRef = useRef<string | null>(null);
  useEffect(() => {
    deltaRefetchChannelRef.current = null;
  }, [activePrivateId]);

  /** chat.message.new / delta 都可能早于 REST cache；无缓存时补拉一次，避免首条消息丢失。 */
  const refetchPrivateHistoryIfUncached = useCallback(
    (messageChannelId: string) => {
      if (
        messageChannelId !== activePrivateId ||
        deltaRefetchChannelRef.current === messageChannelId
      ) {
        return;
      }
      const cached = queryClient.getQueryData<ChannelMessagesCache>([
        "channel",
        messageChannelId,
        "messages",
      ]);
      if (cached) return;
      deltaRefetchChannelRef.current = messageChannelId;
      void privateMessagesQuery.refetch();
    },
    [activePrivateId, privateMessagesQuery, queryClient],
  );

  /**
   * 群聊「成员过程」与私聊频道共用一条会话，但 React Query 缓存键不同。
   * SSE 默认只写 ["channel", privateId, "messages"]，这里把同一 DTO 再桥接到
   * ["channel", groupId, "member-history", seatId]，否则成员过程要等 30s 轮询才刷新。
   */
  const upsertMemberHistoryMessage = useCallback(
    (message: RealtimeChatMessage) => {
      if (!isMemberView || !filterMemberId || !channelId) return;
      const privateChannelId = privateChannelIdBySeat.get(filterMemberId);
      const belongsToMember =
        message.channelId === privateChannelId ||
        message.senderInstanceId === filterMemberId;
      if (!belongsToMember) return;
      const queryKey = [
        "channel",
        channelId,
        "member-history",
        filterMemberId,
      ] as const;
      const cached = queryClient.getQueryData<MessagesResponse>(queryKey);
      if (!cached) {
        void memberHistoryQuery.refetch();
        return;
      }
      // group_post / notify_agent 的群消息投影已由工具 part 完整表达；SSE 再次到达时
      // 不能再插一条正文气泡（opencode 私聊/成员历史只展示工具调用与最终回复）。
      if (toolProducedMessageIds(cached.items).has(message.id)) return;
      // 部分存量 ingress DTO 不带 senderInstanceId；当前视图已明确是哪个席位，
      // 仅对选中成员自己的 agent 消息补回，避免同 agent 多席位时作者串到第一个。
      const normalized =
        message.senderType === "agent" && !message.senderInstanceId
          ? { ...message, senderInstanceId: filterMemberId }
          : message;
      upsertMessage(queryClient, normalized, queryKey);
    },
    [
      isMemberView,
      filterMemberId,
      channelId,
      privateChannelIdBySeat,
      queryClient,
      memberHistoryQuery,
    ],
  );

  /** 当前成员过程视图可见的频道：群频道原消息 + 该席位私聊频道的会话增量。 */
  const isVisibleMessageChannel = useCallback(
    (messageChannelId: string) =>
      messageChannelId === visibleChannelId ||
      (isMemberView &&
        !!filterMemberId &&
        messageChannelId === privateChannelIdBySeat.get(filterMemberId)),
    [visibleChannelId, isMemberView, filterMemberId, privateChannelIdBySeat],
  );

  /**
   * SSE 团队边界守卫（防御性）：本组件的状态（sessionByAgent / loadingByAgent /
   * unreadByInstance …）只应承载**当前团队**的事件。
   *
   * 背景（2026-11-10 实测缺陷）：`/chat` 切群只改 query 参数、路由不变，React 会复用
   * TeamSessionView 实例 ⇒ 上一条群遗留的 tmm_ 状态会显示到另一个群。调用方已用
   * `key={teamId}` 强制重挂载，这里再加一道「事件归属校验」，避免上游载荷形态变化
   * （如 payload.taskId 为空、或 worker 上送伪 scope）时再次串群。
   *
   * 判定依据（服务端实际载荷，见 worker-event.ingress）：
   * - 团队级会话：`taskId` 恒为 `team:<teamId>` 伪 scope；
   * - 任务级会话：`taskId` 为真实 `t_…`，归属经 `payload.teamId`（若带）判定；
   * - 两者都缺失 → 无法判定归属，放行（保持向后兼容，不静默丢事件）。
   */
  const belongsToThisTeam = useCallback(
    (
      payload:
        { taskId?: string | null; teamId?: string | null } | null | undefined,
    ): boolean => {
      const taskId = payload?.taskId ?? null;
      if (taskId && taskId.startsWith("team:")) {
        return taskId === `team:${teamId}`;
      }
      if (payload?.teamId) return payload.teamId === teamId;
      // 真实任务 id：确认该任务属于本团队（缓存里已有则直接判定）
      if (taskId) {
        const cached = queryClient.getQueryData<{ teamId?: string | null }>([
          "task",
          taskId,
        ]);
        if (cached?.teamId) return cached.teamId === teamId;
      }
      return true;
    },
    [teamId, queryClient],
  );

  useRealtimeEvents({
    // 会话统一团队域：只订阅 team: + channel:（群聊/私聊） + global，不再订阅 task:。
    // 回流载荷 taskId 恒 team scope 串/归因透传（LANE-A），守卫一律 team 域放行（见各回调）。
    scope: `team:${teamId}${channelId ? `,channel:${channelId}` : ""}${activePrivateId ? `,channel:${activePrivateId}` : ""},global`,
    enabled: !!teamId && !!user?.id,
    onMessage: (payload) => {
      // team: / global 域会放行其他团队的消息：仅当前可见频道参与滚动、
      // 未读红点、loading 终态清理与失效，避免跨团队事件串群（成员历史 upsert 自带频道校验）。
      if (!isVisibleMessageChannel(payload.message?.channelId)) return;
      scrollToBottom();
      if (effectivePanelTaskId)
        queryClient.invalidateQueries({
          queryKey: ["plans", effectivePanelTaskId],
          exact: true,
        });
      const m = payload.message;
      refetchPrivateHistoryIfUncached(m.channelId);
      upsertMemberHistoryMessage(m);
      if (m.senderType === "agent" && m.senderId) {
        const senderInstanceId =
          (m as unknown as { senderInstanceId?: string }).senderInstanceId ??
          null;
        // 终结信号的 key 形式（senderInstanceId/ta_、senderId/agentId 或 tmm_）可能与起工时
        // 的 canonical key 不同，展开该 agent 全量 key 形式删除，否则残留永久 "操作中"。
        const arrivedKeys = agentKeysFor({
          instanceId: senderInstanceId,
          agentId: m.senderId,
        });
        removeLoadingKeys(arrivedKeys);
        setErrorByAgent((prev) => {
          let next: Record<string, string> | null = null;
          for (const k of arrivedKeys) {
            if (k in prev) {
              if (!next) next = { ...prev };
              delete next[k];
            }
          }
          return next ?? prev;
        });
        // errorTypeByAgent 与 errorByAgent 同步清理，避免终态后只增不删
        setErrorTypeByAgent((prev) => {
          let next: Record<string, string> | null = null;
          for (const k of arrivedKeys) {
            if (k in prev) {
              if (!next) next = { ...prev };
              delete next[k];
            }
          }
          return next ?? prev;
        });
        setSessionByAgent((prev) => {
          let next: Record<string, string> | null = null;
          for (const k of arrivedKeys) {
            const st = prev[k];
            if ((st === "active" || st === "running") && k in prev) {
              if (!next) next = { ...prev };
              delete next[k];
            }
          }
          return next ?? prev;
        });
        // DM 未读红点（共用助手，见 markUnreadForChannel）
        markUnreadForChannel(m);
      }
    },
    onMessagePartDelta: (payload) => {
      const chId = payload.message?.channelId;
      if (!chId || !isVisibleMessageChannel(chId)) return;
      scrollToBottom();
      refetchPrivateHistoryIfUncached(chId);
      upsertMemberHistoryMessage(payload.message);
      if (payload.message.senderType === "agent" && payload.message.senderId) {
        markUnreadForChannel(payload.message);
      }
    },
    onAgentLoading: (payload) => {
      // 团队边界守卫：别的群的 loading 不得进入本群状态表（详见 belongsToThisTeam 注释）
      if (!belongsToThisTeam(payload)) return;
      const sessionId = (payload as { sessionId?: string | null }).sessionId;
      if (sessionId) {
        rememberSession(sessionId, payload.agentId, payload.instanceId);
      }
      const key = payload.instanceId ?? payload.agentId;
      loadingSeenRef.current[key] = Date.now();
      setLoadingByAgent((prev) => ({ ...prev, [key]: payload.phase }));
      clearUnreadForStateKey(key);
    },
    onAgentError: (payload) => {
      if (!belongsToThisTeam(payload)) return;
      const p = payload as {
        sessionId?: string | null;
        error?: unknown;
        message?: unknown;
        errorType?: unknown;
      };
      if (p.sessionId) {
        rememberSession(p.sessionId, payload.agentId, payload.instanceId);
      }
      const detail =
        [p.error, p.message]
          .map((x) => (typeof x === "string" && x.trim() ? x.trim() : null))
          .find(Boolean) ?? "agent error";
      const key = payload.instanceId ?? payload.agentId;
      setErrorByAgent((prev) => ({ ...prev, [key]: detail }));
      if (typeof p.errorType === "string" && p.errorType) {
        const errorType = p.errorType;
        setErrorTypeByAgent((prev) => ({ ...prev, [key]: errorType }));
        // 派发失败不会再收到 agent 终态事件：清掉 loading 并滚到底部展示错误/系统消息，
        // 否则成员视角（hideInlineStatus）或长列表底部之外看起来完全无反馈。
        if (errorType === "dispatch_failed") {
          removeLoadingKeys(
            agentKeysFor({
              instanceId: payload.instanceId,
              agentId: payload.agentId,
            }),
          );
          scrollToBottom();
        }
      }
    },
    onAgentStatus: (payload: AgentStatusEvent) => {
      // team 域放行：taskId 为归因/ team: scope 串，不再按当前任务过滤；
      // 仅当事件明确归属另一团队时丢弃（任务分区群消息的过滤由服务端分区 + 历史接口承担）。
      if (!belongsToThisTeam(payload)) return;
      const agentId = payload.agentId;
      if (!agentId) return;
      if (payload.sessionId) {
        rememberSession(payload.sessionId, agentId, payload.instanceId);
      }
      const key = payload.instanceId ?? agentId;
      if (payload.status === "running") {
        loadingSeenRef.current[key] = Date.now();
        setLoadingByAgent((prev) => ({ ...prev, [key]: "operating" }));
        clearUnreadForStateKey(key);
      } else if (
        payload.status === "completed" ||
        payload.status === "failed"
      ) {
        removeLoadingKeys(agentKeysFor(payload));
      }
    },
    onSessionUpdated: (payload: SessionUpdatedEvent) => {
      if (!payload.sessionId) return;
      // 后台 shell 任务状态变化：立即重取团队状态（头像蓝点/顶部横幅/底部状态同源），
      // 不依赖 5s 轮询；即使当前 sessionId→agent 映射尚未建立也要刷新。
      if (payload.backgroundTasks !== undefined) {
        void queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      }
      const agentId = agentIdBySessionRef.current[payload.sessionId];
      if (!agentId) return;
      const key = instanceIdBySessionRef.current[payload.sessionId] ?? agentId;
      const nextStatus = payload.status;
      if (typeof nextStatus === "string" && nextStatus.length > 0) {
        setSessionByAgent((prev) => ({ ...prev, [key]: nextStatus }));
      }
      if (
        payload.status === "idle" ||
        payload.status === "frozen" ||
        payload.status === "archived"
      ) {
        removeLoadingKeys(
          agentKeysFor({
            instanceId:
              instanceIdBySessionRef.current[payload.sessionId] ?? null,
            agentId,
          }),
        );
        if (
          payload.status === "frozen" ||
          payload.status === "archived"
        ) {
          forgetSession(payload.sessionId);
        }
      }
    },
    onTeamChanged: (payload: any) => {
      invalidateRouteTeamCaches();
      if (effectivePanelTaskId && payload.taskId === effectivePanelTaskId) {
        invalidateTaskCaches(effectivePanelTaskId);
      }
    },
    onTaskStatusChanged: (payload) => {
      if (!effectivePanelTaskId || payload.taskId !== effectivePanelTaskId)
        return;
      invalidateRouteTeamCaches();
      invalidateTaskCaches(effectivePanelTaskId);
    },
    onArtifactSubmitted: (payload) => {
      if (effectivePanelTaskId && payload.taskId === effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["task", effectivePanelTaskId, "artifacts"],
          exact: true,
        });
      }
    },
    onIssueChanged: (payload) => {
      if (effectivePanelTaskId && payload.taskId === effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["task-issues", effectivePanelTaskId],
        });
      }
    },
    onReceiptAcked: (payload) => {
      if (payload.teamId !== teamId) return;
      if (effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["plans", effectivePanelTaskId],
          exact: true,
        });
      }
    },
    onReceiptExpired: (payload) => {
      if (payload.teamId !== teamId) return;
      if (effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["plans", effectivePanelTaskId],
          exact: true,
        });
      }
    },
    onAgentQuestion: (payload: RealtimeQuestionEvent) => {
      const nextQuestion: SessionQuestionData = {
        id: payload.question.id,
        requestId: payload.question.requestId,
        sessionId: payload.question.sessionId,
        kind: payload.question.kind,
        content: payload.question.content,
        status: payload.question.status,
        taskId: payload.question.taskId,
        agentId: payload.question.agentId,
        managedMode: payload.question.managedMode,
      };
      if (payload.resolved) {
        // 当前弹窗或队列中的该条被服务端/他人收敛 → 移出队列并补拉剩余 pending（队列继续往下走）。
        setQuestionQueue((prev) =>
          prev.filter((q) => q.id !== nextQuestion.id),
        );
        queryClient.invalidateQueries({ queryKey: ["questions"] });
        return;
      }
      if (payload.question.status !== "pending") return;
      // team 域放行：问题事件不再按当前任务过滤（与 onAgentStatus 同规则）。
      if (
        payload.taskId &&
        payload.taskId.startsWith("team:") &&
        payload.taskId !== `team:${teamId}`
      )
        return;
      if (payload.question.managedMode) return;
      setQuestionQueue((prev) =>
        prev.some((q) => q.id === nextQuestion.id)
          ? prev
          : [...prev, nextQuestion],
      );
    },
  });

  /* ---------- 提问回复 ---------- */
  /**
   * P5：停止当前运行的 agent 回合（对齐 GUI 停止按钮语义）。
   *
   * 与"重置会话"的区别：只停本轮，会话与历史保留（下一条继续同一会话）。
   * 端点幂等（无运行中会话返回 aborted:false），故连点安全。
   */
  const abortMutation = useMutation({
    mutationFn: async (target?: {
      teamMemberId?: string;
      agentId?: string;
    }) => {
      // 用外层已解析好的 visibleChannelId（群聊=团队频道，私聊=该成员频道），
      // 避免在 mutation 内遮蔽同名变量（会触发 TDZ 自引用）。
      const targetChannel = visibleChannelId;
      if (!targetChannel) throw new Error("当前没有可停止的会话");
      return api.post(`/channels/${targetChannel}/abort`, target ?? {});
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["channels"] });
    },
  });

  const questionReplyMutation = useMutation({
    mutationFn: (input: {
      questionId: string;
      payload: QuestionModalSubmitPayload;
    }) => api.post(`/questions/${input.questionId}/reply`, input.payload),
    onSuccess: (_data, input) => {
      setQuestionSubmitting(false);
      setQuestionQueue((prev) => prev.filter((q) => q.id !== input.questionId));
      queryClient.invalidateQueries({ queryKey: ["questions"] });
    },
    onError: (err, input) => {
      setQuestionSubmitting(false);
      if (
        isApiError(err) &&
        (err.status === 410 || err.code === "QUESTION_EXPIRED")
      ) {
        // 已过期（超 TTL / 重复终态）→ 静默关闭当前条并补拉，让队列下一条继续。
        setQuestionQueue((prev) =>
          prev.filter((q) => q.id !== input.questionId),
        );
        queryClient.invalidateQueries({ queryKey: ["questions"] });
      } else {
        console.error("[TeamSession] question reply failed", {
          questionId: input.questionId,
          error: err,
        });
      }
    },
  });
  const handleQuestionSubmit = (payload: QuestionModalSubmitPayload) => {
    if (!pendingQuestion) return;
    setQuestionSubmitting(true);
    questionReplyMutation.mutate({ questionId: pendingQuestion.id, payload });
  };

  /* ---------- 发送（群聊/私聊路由） ---------- */
  const targetChannelId = isGroupTab
    ? channelId
    : (activePrivateId ?? channelId);
  const privateMentionTarget =
    !isGroupTab && activePrivateId
      ? (teamAgentMembers.find(
          (a) =>
            `private:${privateChannelMap.get(a.instanceId ?? a.id)}` ===
            activeTab,
        ) ?? null)
      : null;
  const sendMutation = useMutation({
    mutationFn: (payload: SendMessagePayload) =>
      api.post(`/channels/${targetChannelId}/messages`, {
        text: payload.text,
        mentions: isGroupTab
          ? [
              ...payload.mentions.map((m) => ({
                type: "agent" as const,
                agentId: m.id,
                ...(m.instanceId ? { instanceId: m.instanceId } : {}),
              })),
              ...(payload.text.includes("@all")
                ? [{ type: "all" as const }]
                : []),
            ]
          : privateMentionTarget
            ? [
                {
                  type: "agent" as const,
                  agentId: privateMentionTarget.id,
                  // 私聊必须带**席位**（instanceId）：同 agent 可能有多席位，
                  // 只传 agentId 会让服务端按 agent 猜一个（2026-11-16 线上事故：
                  // 平台管理私聊的回复被写进项目经理-1 的会话）。
                  ...(privateMentionTarget.instanceId
                    ? { instanceId: privateMentionTarget.instanceId }
                    : {}),
                },
              ]
            : [],
        // 多附件契约：请求体提交 attachments 数组（≤10），不再提交 legacy 单附件三字段；
        // 无附件时不带该字段（服务端按缺省处理）。
        ...(payload.attachments.length > 0
          ? {
              attachments: payload.attachments.map((a) => ({
                url: a.url,
                name: a.name,
                size: a.size,
                ext: a.ext,
              })),
            }
          : {}),
        ...(isGroupTab && panelTaskActive ? { taskId: panelTask!.id } : {}),
      }),
    onSuccess: () => {
      setInput("");
      setSendError(null);
      scrollToBottom(true);
      stickToBottomRef.current = true;
      queryClient.invalidateQueries({
        queryKey: ["channel", targetChannelId, "messages"],
      });
    },
    onError: (err) => {
      console.error("[TeamSession] send message failed", {
        teamId,
        channelId: targetChannelId,
        error: err,
      });
      setSendError(isApiError(err) ? err.message : "发送失败，请稍后重试");
    },
  });
  /**
   * 发送入口：必须把 mutation 的 Promise 交还给 MessageInput。
   * MessageInput 用 `await onSend(...)` 判定成败——**reject 时保留待发送附件**、成功才清空；
   * 这里返回 mutateAsync 的 Promise（失败向上抛），错误文案仍由 sendMutation.onError 展示，
   * MessageInput 内部已 catch，不会产生 unhandled rejection。
   * 早退分支（无目标频道 / 成员被禁用）返回 undefined：视为「未发送」，不算失败。
   */
  const handleSend = (payload: SendMessagePayload): void | Promise<void> => {
    if (!targetChannelId) return;
    setSendError(null);
    const inst = privateMentionTarget;
    if (inst && (inst as { enabled?: boolean | null }).enabled === false)
      return;
    for (const m of payload.mentions) {
      const inst = teamAgentMembers.find(
        (a) =>
          a.id === m.id &&
          (m.instanceId ? a.instanceId === m.instanceId : true),
      );
      if (inst && (inst as { enabled?: boolean | null }).enabled === false)
        return;
    }
    return sendMutation.mutateAsync(payload).then(() => {
      // P2 原型：发送成功给一个轻量「已送达」反馈（2s 后自动消失）。
      setDelivered(true);
      window.setTimeout(() => setDelivered(false), 2000);
    });
  };

  /* ---------- 窗口级拖入上传（从 Finder/桌面等外部拖文件进会话窗口） ---------- */
  /**
   * 拖入的文件一律转交 MessageInput 的命令式 addFiles：
   * 客户端校验（≤10 个、≤20MB）、并发 POST /uploads、待发送 chip、失败提示全部复用同一套
   * 管线，因此拖拽与点击选择/粘贴的行为完全一致（不另开旁路、不重复实现）。
   */
  const handleDroppedFiles = useCallback((files: File[]) => {
    messageInputRef.current?.addFiles(files);
  }, []);
  const { dragActive: fileDragActive, handlers: fileDropHandlers } =
    useFileDrop(handleDroppedFiles);

  /* ---------- 加载更多（群聊/私聊各自独立游标） ---------- */
  const handleLoadMore = useCallback(async () => {
    // 成员视角的数据源是该成员会话历史（可能与群聊同频道、不同 query key）
    if (isMemberView) {
      if (!channelId || !memberHistoryQuery.data?.nextCursor || loadingMore)
        return;
      setLoadingMore(true);
      try {
        const next = await api.get<MessagesResponse>(
          `/channels/${channelId}/messages`,
          {
            query: { cursor: memberHistoryQuery.data.nextCursor, limit: 50 },
          },
        );
        queryClient.setQueryData<MessagesWithSource>(
          ["channel", channelId, "member-history", filterMemberId],
          (old: MessagesWithSource | undefined) => {
            if (!old) return next;
            const existingIds = new Set(old.items.map((o) => o.id));
            return {
              ...(old.source ? { source: old.source } : {}),
              items: capMessages([
                ...next.items.filter((n) => !existingIds.has(n.id)),
                ...old.items,
              ]),
              nextCursor: next.nextCursor,
            };
          },
        );
      } catch (e) {
        console.error("[TeamSession] load more member history failed", {
          teamId,
          channelId,
          error: e,
        });
      } finally {
        setLoadingMore(false);
      }
      return;
    }
    const q = isGroupTab ? messagesQuery : privateMessagesQuery;
    const cid = isGroupTab ? channelId : activePrivateId;
    if (!cid || !q.data?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await api.get<MessagesResponse>(
        `/channels/${cid}/messages`,
        {
          query: { cursor: q.data.nextCursor, limit: 50 },
        },
      );
      queryClient.setQueryData<MessagesWithSource>(
        ["channel", cid, "messages"],
        (old) => {
          if (!old) return next;
          const existingIds = new Set(old.items.map((o) => o.id));
          return {
            ...(old.source ? { source: old.source } : {}),
            items: capMessages([
              ...next.items.filter((n) => !existingIds.has(n.id)),
              ...old.items,
            ]),
            nextCursor: next.nextCursor,
          };
        },
      );
    } catch (e) {
      console.error("[TeamSession] load more messages failed", {
        teamId,
        channelId: cid,
        error: e,
      });
    } finally {
      setLoadingMore(false);
    }
  }, [
    isGroupTab,
    messagesQuery,
    privateMessagesQuery,
    channelId,
    activePrivateId,
    loadingMore,
    queryClient,
    teamId,
    isMemberView,
    memberHistoryQuery,
    filterMemberId,
  ]);

  /* ---------- 成员管理（挂聚焦任务实例维度；无聚焦任务时只读） ---------- */
  const hasPanelTask = !!effectivePanelTaskId;
  const toggleEnabledMutation = useMutation({
    mutationFn: ({
      instanceId,
      enabled,
    }: {
      instanceId: string;
      enabled: boolean;
    }) =>
      api.patch<TaskDetail>(
        `/tasks/${effectivePanelTaskId}/instances/${instanceId}`,
        { enabled },
      ),
    onSuccess: (updated, variables) => {
      queryClient.setQueryData<TaskDetail>(
        ["task", effectivePanelTaskId],
        updated,
      );
      queryClient.invalidateQueries({
        queryKey: ["task", effectivePanelTaskId],
      });
      const name = teamAgentMembers.find(
        (a) => (a.instanceId ?? a.id) === variables.instanceId,
      )?.name;
      setNotice({
        kind: "success",
        text: name
          ? `${variables.enabled ? "已启用" : "已禁用"}「${name}」`
          : `已切换「${variables.instanceId}」状态`,
      });
    },
    onError: (err) => {
      console.error("[TeamSession] toggle instance failed", {
        teamId,
        taskId: effectivePanelTaskId,
        error: err,
      });
      setNotice({
        kind: "error",
        text: isApiError(err) ? err.message : "切换成员状态失败，请稍后重试",
      });
    },
  });
  const handleToggleEnabled = (instanceId: string, enabled: boolean) => {
    if (
      toggleEnabledMutation.isPending &&
      toggleEnabledMutation.variables?.instanceId === instanceId
    )
      return;
    toggleEnabledMutation.mutate({ instanceId, enabled });
  };
  const togglePendingInstanceId = toggleEnabledMutation.isPending
    ? (toggleEnabledMutation.variables?.instanceId ?? null)
    : null;
  const instanceModelMutation = useMutation({
    mutationFn: ({
      instanceId,
      modelId,
    }: {
      instanceId: string;
      modelId: string | null;
    }) =>
      api.patch(`/teams/${teamId}/members/${instanceId}`, {
        overrideModelId: modelId ?? null,
      }),
    onSuccess: () => {
      // 会话页 teamAgentMembers 有任务实例时优先读聚焦任务实例（["task", effectivePanelTaskId]），
      // 仅失效 team 缓存 UI 不刷新——需同时失效 task 缓存（成员模型覆盖展示断链修复）。
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      if (effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["task", effectivePanelTaskId],
        });
      }
    },
    onError: (err) => {
      console.error("[TeamSession] change member model failed", {
        teamId,
        error: err,
      });
    },
  });
  const instanceWorkerMutation = useMutation({
    mutationFn: ({
      instanceId,
      workerId,
    }: {
      instanceId: string;
      workerId: string | null;
    }) =>
      api.patch(`/teams/${teamId}/members/${instanceId}`, {
        preferredWorkerId: workerId ?? null,
      }),
    onSuccess: () => {
      // 会话页 teamAgentMembers 有任务实例时优先读聚焦任务实例（["task", effectivePanelTaskId]），
      // 仅失效 team 缓存 UI 不刷新——需同时失效 task 缓存（成员 worker 覆盖展示断链修复）。
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      if (effectivePanelTaskId) {
        queryClient.invalidateQueries({
          queryKey: ["task", effectivePanelTaskId],
        });
      }
    },
    onError: (err) => {
      console.error("[TeamSession] change member worker failed", {
        teamId,
        error: err,
      });
    },
  });
  const resetSessionMutation = useMutation({
    mutationFn: ({ memberId }: { instanceId: string; memberId: string }) =>
      api.post<{ teamId: string; memberId: string; session: unknown }>(
        `/teams/${teamId}/members/${memberId}/reset-session`,
        {},
      ),
    onSuccess: (_data, variables) => {
      const name = teamAgentMembers.find(
        (a) => (a.instanceId ?? a.id) === variables.instanceId,
      )?.name;
      setNotice({
        kind: "success",
        text: name ? `已重置「${name}」的会话` : "已重置该成员的会话",
      });
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      if (effectivePanelTaskId)
        queryClient.invalidateQueries({
          queryKey: ["task", effectivePanelTaskId],
        });
    },
    onError: (err) => {
      console.error("[TeamSession] reset session failed", {
        teamId,
        error: err,
      });
      setNotice({
        kind: "error",
        text: isApiError(err) ? err.message : "重置会话失败，请稍后重试",
      });
    },
  });
  // 实例 key → 团队成员 id（tmm_）：团队成员来源时 instanceId 本身即 tmm_；
  // 任务实例来源时按 agentId+seq 匹配 team.members（与私聊建频道同规则）。
  // 解析不到 tmm_ 返回 null——绝不回退把非 tmm_ id 当成员 id POST（会打到错误/404 路由）。
  const resolveResetMemberId = (instanceId: string): string | null => {
    const member = teamAgentMembers.find(
      (a) => (a.instanceId ?? a.id) === instanceId,
    );
    if (member?.instanceId?.startsWith("tmm_")) return member.instanceId;
    const matched =
      team?.members.find(
        (m) => m.agentId === member?.id && m.seq === member?.seq,
      ) ?? team?.members.find((m) => m.agentId === member?.id);
    return matched?.id?.startsWith("tmm_") ? matched.id : null;
  };
  const handleResetSession = (instanceId: string) => {
    if (resetSessionMutation.isPending) return;
    const memberId = resolveResetMemberId(instanceId);
    if (!memberId) {
      setNotice({ kind: "error", text: "找不到该成员，无法重置会话" });
      return;
    }
    resetSessionMutation.mutate({ instanceId, memberId });
  };
  const resetPendingInstanceId = resetSessionMutation.isPending
    ? (resetSessionMutation.variables?.instanceId ?? null)
    : null;
  // 成员增员是团队级操作：TeamMember（tmm_）是不依附任务的持久单元，恒走 POST /teams/:id/members，
  // 与任务状态无关（服务端在此处写入「{alias} 已加入团队」群系统消息）。
  const addTeamMemberMutation = useMutation({
    mutationFn: (payload: AddInstancePayload) =>
      teamsApi.addMember(teamId, {
        ...(payload.roleId ? { roleId: payload.roleId } : {}),
        ...(payload.agentId ? { agentId: payload.agentId } : {}),
        ...(payload.alias ? { alias: payload.alias } : {}),
      }),
    onSuccess: (updated) => {
      setAddError(null);
      queryClient.setQueryData<TeamDto>(["team", teamId], updated);
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      // 成员面板优先读聚焦任务 task.instances（服务端由团队成员派生），需刷新任务维度缓存。
      if (effectivePanelTaskId)
        queryClient.invalidateQueries({
          queryKey: ["task", effectivePanelTaskId],
        });
    },
    onError: (err) => {
      console.error("[TeamSession] add team member failed", {
        teamId,
        error: err,
      });
      setAddError(isApiError(err) ? err.message : "添加实例失败，请稍后重试");
    },
  });
  const handleAddInstance = async (
    payload: AddInstancePayload,
  ): Promise<boolean> => {
    if (addTeamMemberMutation.isPending) return false;
    if (!payload.roleId && !payload.agentId) return false;
    setAddError(null);
    return new Promise((resolve) => {
      const callbacks = {
        onSuccess: () => resolve(true),
        onError: () => resolve(false),
      };
      // 成员增员是团队级操作，与任务状态无关，恒走 POST /teams/:id/members。
      addTeamMemberMutation.mutate(payload, callbacks);
    });
  };

  /* ---------- 当前任务开关 + 评审（托管模式为团队级：PATCH /teams/:id） ---------- */
  const managedModeMutation = useMutation({
    mutationFn: (managed: boolean) =>
      teamsApi.update(teamId, { managedMode: managed }),
    onSuccess: (updated) => {
      queryClient.setQueryData<TeamDto>(["team", teamId], updated);
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    },
    onError: (err) => {
      console.error("[TeamSession] toggle managed mode failed", {
        teamId,
        error: err,
      });
    },
  });
  const setMainAgentMutation = useMutation({
    mutationFn: (memberId: string) =>
      teamsApi.update(teamId, { mainAgentMemberId: memberId }),
    onSuccess: (updated) => {
      queryClient.setQueryData<TeamDto>(["team", teamId], updated);
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    },
    onError: (err) => {
      console.error("[TeamSession] set main agent failed", {
        teamId,
        error: err,
      });
    },
  });
  const selectedMemberKey = useMemo(() => {
    if (!activePrivateId) return null;
    const hit = Array.from(privateChannelMap.entries()).find(
      ([, cid]) => cid === activePrivateId,
    )?.[0];
    return hit ?? null;
  }, [privateChannelMap, activePrivateId]);
  /** 当前成员/私聊视角对应的席位；其他 Agent 发来的私聊镜像对该视角而言是入站指令。 */
  const currentSeatId = isMemberView ? filterMemberId : selectedMemberKey;

  const allMessages: RealtimeChatMessage[] = isMemberView
    ? (memberHistoryQuery.data?.items ?? [])
    : isGroupTab
      ? (messagesQuery.data?.items ?? [])
      : (privateMessagesQuery.data?.items ?? []);
  // in-flight（status=processing）agent 消息不再抽出独立渲染：私聊与终态消息共用同一条
  // MsgParts variant="line" 渲染路径（服务端 mergeSessionWithPlatform 已按 createdAt
  // 并入真实时间线）。群聊 Tab 渲染路径逐字节不变。
  const messages: RealtimeChatMessage[] = allMessages;
  /** 当前激活的消息数据源（成员视角 / 群聊 / 私聊），用于加载、失败与空态判断。 */
  const activeMessagesQuery = isMemberView
    ? memberHistoryQuery
    : isGroupTab
      ? messagesQuery
      : privateMessagesQuery;
  /** 会话历史是否由 worker 会话直读（session）还是回退平台表（db）。 */
  const activeHistorySource: SessionHistorySource | undefined = isMemberView
    ? memberHistoryQuery.data?.source
    : isGroupTab
      ? undefined
      : privateMessagesQuery.data?.source;
  /** 当前查看的席位是否已绑定 worker（用于避免「从未建会话」时的 db 提示误报）。 */
  const activeSeatCurrentWorkerId = useMemo(() => {
    if (!currentSeatId) return null;
    const seat = team?.members.find((m) => m.id === currentSeatId);
    if (seat?.currentWorkerId) return seat.currentWorkerId;
    const agent = teamAgentMembers.find(
      (a) => a.instanceId === currentSeatId || a.id === currentSeatId,
    );
    return agent?.currentWorkerId ?? null;
  }, [currentSeatId, team, teamAgentMembers]);
  const dbFallbackNoticeKey = `${visibleChannelId ?? ""}:${currentSeatId ?? ""}`;
  const showDbFallbackNotice =
    activeHistorySource === "db" &&
    !!activeSeatCurrentWorkerId &&
    dismissedDbFallbackKey !== dbFallbackNoticeKey;

  /**
   * 右侧导航条锚点：一条有文本的消息一个。
   * 纯过程消息不进导航（成员视角已聚合进过程组，摘要为空会让刻度失去意义）。
   */
  const navAnchors: MessageNavAnchor[] = useMemo(() => {
    const out: MessageNavAnchor[] = [];
    for (const m of messages) {
      const raw = ((m as unknown as { content?: { text?: string } })?.content
        ?.text ?? "") as string;
      const text = stripInjectedContext(raw).replace(/\s+/g, " ").trim();
      if (!text) continue;
      const st = (m as unknown as { senderType?: string }).senderType;
      const role: MessageNavAnchor["role"] =
        st === "user"
          ? "user"
          : st === "system"
            ? "system"
            : st === "external"
              ? "external"
              : "agent";
      const inst = (m as unknown as { senderInstanceId?: string | null })
        .senderInstanceId;
      out.push({
        id: (m as unknown as { id: string }).id,
        label: text.slice(0, 140),
        author: inst ? (nameByStateKey.get(inst) ?? undefined) : undefined,
        role,
      });
    }
    return out;
  }, [messages, nameByStateKey]);

  /** 右侧导航条拖拽框选：把两端锚点之间的所有消息（含过程消息）设为选中。 */
  const handleOrganizeBrush = (startId: string, endId: string) => {
    const ids = messages.map((m) => (m as unknown as { id: string }).id);
    const a = ids.indexOf(startId);
    const b = ids.indexOf(endId);
    if (a < 0 || b < 0) return;
    const picked = ids.slice(Math.min(a, b), Math.max(a, b) + 1);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of picked) next.add(id);
      return next;
    });
    setOrganizeError(null);
  };

  /**
   * 成员视角的过程规模统计（用于**折叠历史过程**）。
   *
   * 为什么需要：成员视角展示该成员**完整会话历史**，而每个历史轮次都带一组
   * `reasoning/tool` 片段 ⇒ 列表里出现满屏重复的「过程 · 1 次工具调用 · 1 段思考」
   * （用户实测反馈：缩略信息没有实际意义、把正文全挤没了）。
   * 处理策略：历史轮次只保留**正文**，最新一轮保留可展开过程，并在顶部给一条汇总。
   */
  const nextCursor = isMemberView
    ? (memberHistoryQuery.data?.nextCursor ?? null)
    : isGroupTab
      ? (messagesQuery.data?.nextCursor ?? null)
      : (privateMessagesQuery.data?.nextCursor ?? null);
  const dateSeparatorFlagsByIndex = useMemo(
    () => dateSeparatorFlags(messages),
    [messages],
  );

  /**
   * 连续相同 system 消息的合并元数据（渲染期派生，见 lib/system-message-grouping）：
   * 批量归档等场景会逐条写入同一句系统文案，渲染循环据此跳过重复条、在组内第一条上
   * 展示 ×N 徽章。不写回缓存——实时 chat.message.new 到达时 messages 变化 → 重算 →
   * 计数实时 +1。
   */
  const systemGroupMeta = useMemo(
    () => groupSystemMessages(messages),
    [messages],
  );

  /** 单条消息展示解析（角色/作者/缩写/parts/附件/@我/发送实例）：历史 map 与置底 live 行共用。 */
  const resolveMessage = useCallback((msg: RealtimeChatMessage) => {
    const agent = msg.senderId ? agentMap.get(msg.senderId) : undefined;
    const memberHit = msg.senderId
      ? teamMemberById.get(msg.senderId)
      : undefined;
    const senderInstanceId = (msg as unknown as { senderInstanceId?: string })
      .senderInstanceId;
    // 同 agent 多席位（如两个 tester 都是 a_tester）时，senderId 只能定位到 Agent 模板，
    // 必须优先用 senderInstanceId(tmm_) 定位具体席位，否则两个成员的回复都会被显示成
    // 第一个席位（实测：测试-2 的私聊消息头像/作者显示为测试-1）。
    const senderInstanceMember = senderInstanceId
      ? teamMemberById.get(senderInstanceId)
      : undefined;
    // 外部渠道（企微）消息：senderId 承载的是**外部发送者展示名**（见
    // message-inbound.service.ts），不是 agentId/成员 id —— 不可拿它查业务
    // 映射或推断角色，否则查不到就回落成硬编码 "developer"（曾把企微消息
    // 误显示为「开发者」）。此处直接用其作作者名，角色标签走中性 external。
    const isExternal =
      (msg as unknown as { senderType: string }).senderType === "external";
    const role: RoleKey =
      agent?.role ??
      senderInstanceMember?.role ??
      memberHit?.role ??
      (msg.senderId ? toRole(msg.senderId) : null) ??
      "developer";
    // B5/B9：三路业务映射先解析出展示名，裸 sender/成员/实例 id 一律被过滤，
    // 全部落空时不传 author（由 MessageIdentity/ChatBubble 回落角色标签）。
    // 外部渠道消息优先用目录里的最新姓名：senderId 是入站当时的展示名快照，
    // 用户把外部用户改名后应显示新姓名，而不是历史快照（用户反馈的核心问题）。
    const externalUserId = (
      msg as unknown as { externalUserId?: string | null }
    ).externalUserId;
    const externalDisplayName = isExternal
      ? ((externalUserId ? externalUserNameById[externalUserId] : undefined) ??
        msg.senderId)
      : undefined;
    // 顺序：具体席位(tmm) > 任务实例 > 外部发送者 > Agent 模板名 > senderId 成员。
    const author = resolveDisplayAuthor([
      senderInstanceMember?.name,
      senderInstanceId ? instanceNameById.get(senderInstanceId) : undefined,
      externalDisplayName,
      agent?.name,
      memberHit?.name,
    ]);
    // B8：头像缩写只从已解析的人名/别名生成（裸 id 已在 resolveDisplayAuthor 被丢弃），
    // 解析不到名字 → undefined → AgentAvatar 回落角色字母，同角色不同成员因此不撞字母
    const initials = messageInitials(author);
    // 过程片段裁剪规则（按**数据源**而非 Tab 判定，2026-11-10 修正）：
    // - 群聊「全部」视角：数据源是平台消息表（只有 group_post 发布的结论），保留 text；
    // - **群聊「成员」视角**：数据源已切到该成员的 session-history，与私聊同源，
    //   必须全量透传 reasoning/thinking/tool —— 此前按 isGroupTab 一刀切只留 text，
    //   导致点了成员也看不到思考与工具卡片（用户反馈的核心问题）；
    // - 私聊：session-history，全量透传（后端已做 synthetic/过程 part 策展）。
    const richSource = !isGroupTab || isMemberView;
    const rawParts = (msg as unknown as { content?: { parts?: unknown } })
      ?.content?.parts;
    const parts = Array.isArray(rawParts)
      ? richSource
        ? (rawParts as unknown[])
        : (rawParts as unknown[]).filter(
            (p) =>
              (p as { type?: string; synthetic?: boolean }).type === "text" &&
              !(p as { type?: string; synthetic?: boolean }).synthetic,
          )
      : [];
    const isMentionMe =
      Array.isArray((msg as unknown as { mentions?: unknown }).mentions) &&
      ((
        msg as unknown as { mentions: { type?: string; userId?: string }[] }
      ).mentions.some(
        (m) =>
          m.type === "user" && m.userId === useAuthStore.getState().user?.id,
      ) ||
        (msg as unknown as { mentions: { type?: string }[] }).mentions.some(
          (m) => m.type === "all",
        ));
    const attachments = resolveMessageAttachments(msg);
    return {
      isExternal,
      role,
      author,
      initials,
      parts,
      isMentionMe,
      attachments,
      senderInstanceId,
    };
  }, [
    agentMap,
    teamMemberById,
    externalUserNameById,
    instanceNameById,
    isGroupTab,
    isMemberView,
  ]);

  /* ---------- 渲染守卫 ---------- */
  if (teamQuery.isPending) {
    return (
      <div
        data-testid="team-session-loading"
        style={{ padding: space.xl, color: neutral[500], ...baseFont }}
      >
        加载团队中…
      </div>
    );
  }
  if (teamQuery.isError || !team) {
    const msg =
      teamQuery.isError && isApiError(teamQuery.error)
        ? teamQuery.error.message
        : "加载团队失败";
    const is404 =
      teamQuery.isError &&
      isApiError(teamQuery.error) &&
      teamQuery.error.status === 404;
    return (
      <div
        data-testid="team-session-error"
        role="alert"
        style={{ padding: space.xl, ...baseFont }}
      >
        <div
          style={{ color: "var(--color-danger-text)", fontSize: fontSize.md }}
        >
          {is404 ? "团队不存在" : msg}
        </div>
        <button
          type="button"
          onClick={() => router.push("/teams")}
          style={{
            marginTop: space.md,
            padding: `${space.sm}px ${space.lg}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            background: "var(--color-surface)",
            cursor: "pointer",
          }}
        >
          返回团队列表
        </button>
      </div>
    );
  }
  if (channelsQuery.isPending) {
    return (
      <div
        data-testid="team-session-loading"
        style={{ padding: space.xl, color: neutral[500], ...baseFont }}
      >
        加载会话中…
      </div>
    );
  }
  if (!channel) {
    const isForbidden =
      channelsQuery.isError &&
      isApiError(channelsQuery.error) &&
      channelsQuery.error.status === 403;
    return (
      <div
        data-testid="team-session-empty"
        style={{ padding: space.xl, ...baseFont }}
      >
        <div style={{ color: neutral[600] }}>
          {isForbidden
            ? "无权访问该团队频道"
            : "暂无团队群聊频道（team_group）"}
        </div>
        <div
          style={{
            fontSize: fontSize.xs,
            color: neutral[500],
            marginTop: space.sm,
          }}
        >
          {isForbidden
            ? "请联系团队管理员将您加入团队成员后重试"
            : "请确认团队已创建，稍后重试"}
        </div>
        <button
          type="button"
          onClick={() => channelsQuery.refetch()}
          style={{
            marginTop: space.md,
            padding: `${space.sm}px ${space.lg}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            background: "var(--color-surface)",
            cursor: "pointer",
          }}
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="team-session-root"
      {...fileDropHandlers}
      style={{
        position: "relative",
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        height: "100%",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        ...baseFont,
      }}
    >
      {/* 顶栏：团队名 + 活跃任务胶囊组 + 活跃/待开始计数 + 刷新 + 头像组 */}
      {!embedded && (
        <header
          style={{
            height: 64,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: space.md,
            padding: `0 ${space.xl}px`,
            backgroundColor: "var(--color-surface)",
            borderBottom: `1px solid ${neutral[200]}`,
          }}
        >
          <style>{`@keyframes team-task-breathe { 0%,100%{opacity:.25} 50%{opacity:1} }`}</style>
          <div style={{ minWidth: 0 }}>
            <div
              style={{ display: "flex", alignItems: "center", gap: space.sm }}
            >
              <TeamSwitcher
                currentTeamId={teamId}
                currentTeamName={team.name}
              />
              <span
                style={{
                  fontSize: fontSize.lg,
                  fontWeight: 600,
                  color: neutral[900],
                }}
              >
                · 团队会话
              </span>
              {(() => {
                const activeTasks = teamTaskItems
                  .filter(
                    (t) => t.status === "in_progress" || t.status === "blocked",
                  )
                  .sort(
                    (a, b) =>
                      new Date(b.startedAt ?? b.createdAt).getTime() -
                      new Date(a.startedAt ?? a.createdAt).getTime(),
                  );
                const selectedNotInPills =
                  !!panelTask &&
                  !activeTasks.some((t) => t.id === panelTask.id);
                const pillBtnStyle = (selected: boolean): CSSProperties => ({
                  fontSize: fontSize.xs,
                  color: "var(--color-primary)",
                  backgroundColor: selected
                    ? "var(--color-primary)"
                    : "color-mix(in srgb, var(--color-primary) 8%, transparent)",
                  border: `1px solid ${selected ? "var(--color-primary)" : "color-mix(in srgb, var(--color-primary) 22%, transparent)"}`,
                  padding: "1px 8px",
                  borderRadius: radius.pill,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  maxWidth: 240,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: space.xs,
                });
                const openDetail = (taskId: string) => {
                  setTaskDetailTaskId(taskId);
                  setTaskDetailOpen(true);
                };
                return (
                  <>
                    {selectedNotInPills && (
                      <button
                        type="button"
                        data-testid="team-session-current-task"
                        data-task-id={panelTask!.id}
                        onClick={() => openDetail(panelTask!.id)}
                        title="打开任务详情抽屉"
                        style={{
                          fontSize: fontSize.xs,
                          color: neutral[600],
                          backgroundColor: "var(--color-surface)",
                          border: `1px solid ${neutral[300]}`,
                          padding: "1px 8px",
                          borderRadius: radius.pill,
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          maxWidth: 240,
                        }}
                      >
                        {panelTask!.title}
                      </button>
                    )}
                    {activeTasks.slice(0, 2).map((t) => {
                      const selected = t.id === effectivePanelTaskId;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          data-testid={
                            selected
                              ? "team-session-current-task"
                              : "team-session-active-task"
                          }
                          data-task-id={t.id}
                          data-status={t.status}
                          onClick={() => openDetail(t.id)}
                          title="打开任务详情抽屉"
                          style={pillBtnStyle(selected)}
                        >
                          <span
                            aria-hidden
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: "50%",
                              flexShrink: 0,
                              backgroundColor:
                                t.status === "blocked"
                                  ? "var(--color-danger-text)"
                                  : "#10B981",
                              animation:
                                t.status === "in_progress"
                                  ? "team-task-breathe 1.6s ease-in-out infinite"
                                  : undefined,
                            }}
                          />
                          {t.title}
                        </button>
                      );
                    })}
                    {activeTasks.length > 2 && (
                      <span
                        style={{ position: "relative", display: "inline-flex" }}
                      >
                        <button
                          type="button"
                          data-testid="team-session-active-more"
                          onClick={() => setActiveListOpen((o) => !o)}
                          title="展开全部活跃任务"
                          style={{
                            fontSize: fontSize.xs,
                            color: "var(--color-primary)",
                            backgroundColor:
                              "color-mix(in srgb, var(--color-primary) 8%, transparent)",
                            border:
                              "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
                            padding: "1px 8px",
                            borderRadius: radius.pill,
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                            fontWeight: 600,
                          }}
                        >
                          +{activeTasks.length - 2}
                        </button>
                        {activeListOpen && (
                          <div
                            data-testid="team-session-active-list"
                            style={{
                              position: "absolute",
                              top: "calc(100% + 4px)",
                              left: 0,
                              zIndex: 60,
                              minWidth: 260,
                              maxHeight: 280,
                              overflowY: "auto",
                              backgroundColor: "var(--color-surface)",
                              border: `1px solid ${neutral[200]}`,
                              borderRadius: radius.md,
                              boxShadow: "0 8px 24px rgba(15,23,42,.12)",
                              padding: space.sm,
                              display: "flex",
                              flexDirection: "column",
                              gap: space.xs,
                            }}
                          >
                            {activeTasks.map((t) => {
                              const selected = t.id === effectivePanelTaskId;
                              return (
                                <button
                                  key={t.id}
                                  type="button"
                                  data-testid="team-session-active-list-item"
                                  data-task-id={t.id}
                                  onClick={() => {
                                    setActiveListOpen(false);
                                    openDetail(t.id);
                                  }}
                                  style={{
                                    display: "flex",
                                    alignItems: "center",
                                    gap: space.xs,
                                    padding: `${space.xs}px ${space.sm}px`,
                                    borderRadius: radius.sm,
                                    border: `1px solid ${selected ? "color-mix(in srgb, var(--color-primary) 28%, transparent)" : neutral[200]}`,
                                    backgroundColor: selected
                                      ? "color-mix(in srgb, var(--color-primary) 8%, transparent)"
                                      : "var(--color-surface)",
                                    color: neutral[700],
                                    fontSize: fontSize.sm,
                                    cursor: "pointer",
                                    textAlign: "left",
                                    fontFamily: fontFamily.body,
                                    minWidth: 0,
                                  }}
                                >
                                  <span
                                    aria-hidden
                                    style={{
                                      width: 7,
                                      height: 7,
                                      borderRadius: "50%",
                                      flexShrink: 0,
                                      backgroundColor:
                                        t.status === "blocked"
                                          ? "var(--color-danger-text)"
                                          : "#10B981",
                                      animation:
                                        t.status === "in_progress"
                                          ? "team-task-breathe 1.6s ease-in-out infinite"
                                          : undefined,
                                    }}
                                  />
                                  <span
                                    style={{
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                      minWidth: 0,
                                    }}
                                  >
                                    {selected ? "✓ " : ""}
                                    {t.title}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </span>
                    )}
                    {activeTasks.length === 0 && !selectedNotInPills && (
                      <span
                        data-testid="team-session-idle"
                        style={{ fontSize: fontSize.xs, color: neutral[500] }}
                      >
                        团队空闲
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
            <div
              style={{
                fontSize: fontSize.xs,
                color: neutral[500],
                marginTop: 2,
              }}
            >
              常驻群聊 · 按团队复用，切任务不切群 ·{" "}
              {(team.members ?? []).length} 成员 · 进行中{" "}
              {team.activeTaskCount ??
                teamTaskItems.filter(
                  (t) => t.status === "in_progress" || t.status === "blocked",
                ).length}{" "}
              · 待开始{" "}
              {teamTaskItems.filter((t) => t.status === "pending").length}
            </div>
          </div>
          <div
            style={{
              marginLeft: "auto",
              display: "flex",
              alignItems: "center",
              gap: space.sm,
            }}
          >
            <button
              type="button"
              data-testid="team-session-refresh"
              aria-label="刷新会话"
              onClick={() => {
                queryClient.invalidateQueries({
                  queryKey: ["channel", channelId, "messages"],
                });
                queryClient.invalidateQueries({
                  queryKey: ["channels", "team_group", teamId],
                });
                queryClient.invalidateQueries({ queryKey: ["team", teamId] });
              }}
              style={{
                width: 32,
                height: 32,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                background: "var(--color-surface)",
                color: neutral[500],
                cursor: "pointer",
              }}
            >
              <Icon name="refresh" size={14} />
            </button>
            <div style={{ display: "flex" }}>
              {teamAgentMembers.slice(0, 5).map((a, i) => (
                <span
                  key={a.instanceId ?? a.id}
                  style={{ marginLeft: i === 0 ? 0 : -8 }}
                >
                  <AgentAvatar
                    role={a.role}
                    size="sm"
                    style={{ border: "2px solid #FFF" }}
                  />
                </span>
              ))}
            </div>
          </div>
        </header>
      )}
      {taskParamError && (
        <div
          data-testid="session-task-param-error"
          role="alert"
          style={{
            ...(compactHeight
              ? {
                  position: "absolute",
                  top: 8,
                  left: 12,
                  right: 12,
                  zIndex: 40,
                }
              : { flexShrink: 0 }),
            padding: `${space.xs}px ${space.md}px`,
            backgroundColor: "rgba(220,38,38,0.08)",
            borderBottom: "1px solid rgba(220,38,38,0.20)",
            color: "var(--color-danger-text)",
            fontSize: fontSize.sm,
          }}
        >
          {taskParamError}
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="session-notice"
          data-kind={notice.kind}
          style={{
            ...(compactHeight
              ? {
                  position: "absolute",
                  top: 8,
                  left: 12,
                  right: 12,
                  zIndex: 40,
                  margin: 0,
                  boxShadow: "0 8px 24px rgba(15,23,42,.16)",
                }
              : { flexShrink: 0, margin: `${space.sm}px ${space.xl}px 0` }),
            padding: `${space.xs}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor:
              notice.kind === "success"
                ? "rgba(16,185,129,0.10)"
                : "rgba(239,68,68,0.10)",
            border: "1px solid rgba(16,185,129,0.28)",
            color:
              notice.kind === "success"
                ? "#065F46"
                : "var(--color-danger-text)",
            fontSize: fontSize.sm,
          }}
        >
          {notice.text}
        </div>
      )}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          display: "flex",
          position: "relative",
        }}
      >
        {/* 左侧完整成员面板（embedded 由 /chat 左列表承担，隐藏） */}
        {!embedded && (
          <>
            {membersPanel.collapsed ? (
              <PanelExpandRail
                side="left"
                label="展开成员面板"
                hint="成员"
                testId="members-panel-rail"
                onExpand={membersPanel.expand}
              />
            ) : (
              <>
                <TeamMembersPanel
                  agents={teamAgentMembers}
                  loadingAgentIds={loadingAgentIds}
                  sessionStatusByAgent={sessionByAgent}
                  agentOptions={roleOptionsOf(agentsQuery.data?.items ?? [])}
                  customAgents={customAgentsOf(agentsQuery.data?.items ?? [])}
                  adding={addTeamMemberMutation.isPending}
                  addError={addError}
                  onAddInstance={handleAddInstance}
                  width={membersPanel.width}
                  onToggleEnabled={
                    hasPanelTask ? handleToggleEnabled : undefined
                  }
                  togglePendingInstanceId={togglePendingInstanceId}
                  onResetSession={hasPanelTask ? handleResetSession : undefined}
                  resetPendingInstanceId={resetPendingInstanceId}
                  onChangeModel={(instanceId: string, modelId: string | null) =>
                    instanceModelMutation.mutate({ instanceId, modelId })
                  }
                  onChangeWorker={(
                    instanceId: string,
                    workerId: string | null,
                  ) => instanceWorkerMutation.mutate({ instanceId, workerId })}
                  teamPreferredWorkerId={team?.preferredWorkerId ?? null}
                  onSetMainAgent={(memberId: string) => {
                    if (!setMainAgentMutation.isPending)
                      setMainAgentMutation.mutate(memberId);
                  }}
                  onSelectMember={(instanceId) => handlePrivateTab(instanceId)}
                  selectedKey={selectedMemberKey}
                  footerText={dmError ?? "点击成员进入与该实例的私聊"}
                />
                <PanelGutter
                  side="left"
                  testId="members-panel-gutter"
                  label="调整成员面板宽度"
                  width={membersPanel.width}
                  onResizeStart={membersPanel.onResizeStart}
                  onNudge={membersPanel.nudge}
                  onCollapse={membersPanel.collapse}
                />
              </>
            )}
          </>
        )}

        {/* 中央聊天区：私聊 Tabs + 消息列表 + 输入 */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            backgroundColor: neutral[50],
          }}
        >
          {embedded && isMobile && onOpenConversationList && (
            <div
              data-testid="team-session-mobile-bar"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexShrink: 0,
                padding: "8px 12px",
                borderBottom: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                ...baseFont,
              }}
            >
              <button
                type="button"
                data-testid="chat-open-conversations"
                aria-label="打开会话列表"
                onClick={onOpenConversationList}
                style={{
                  width: 32,
                  height: 32,
                  flexShrink: 0,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.lg,
                  lineHeight: 1,
                  cursor: "pointer",
                }}
              >
                ☰
              </button>
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: fontSize.md,
                  fontWeight: 700,
                  color: neutral[900],
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {team.name} · 会话
              </div>
              {hideRightPanel && onOpenSelectedMemberPanel ? (
                <button
                  type="button"
                  data-testid="chat-open-info-panel"
                  onClick={onOpenSelectedMemberPanel}
                  style={{
                    flexShrink: 0,
                    padding: "5px 10px",
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.xs,
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  成员信息
                </button>
              ) : !hideRightPanel ? (
                <button
                  type="button"
                  data-testid="chat-open-task-panel"
                  onClick={() => taskPanel.expand()}
                  style={{
                    flexShrink: 0,
                    padding: "5px 10px",
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.xs,
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  团队 / 任务
                </button>
              ) : null}
            </div>
          )}
          {embeddedHeader}
          <div
            data-testid="dm-tabs"
            style={{
              display: embedded ? "none" : "flex",
              alignItems: "center",
              gap: space.sm,
              padding: `${space.sm}px ${space.xl}px`,
              borderBottom: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              overflowX: "auto",
              ...baseFont,
            }}
          >
            <style>{`@keyframes dm-tab-spin { to { transform: rotate(360deg); } }`}</style>
            <button
              type="button"
              data-testid="dm-tab-group"
              data-active={isGroupTab ? "true" : "false"}
              onClick={() => setActiveTab("group")}
              style={{
                padding: `${space.xs}px ${space.md}px`,
                borderRadius: radius.pill,
                border: `1px solid ${isGroupTab ? "var(--color-primary)" : neutral[200]}`,
                backgroundColor: isGroupTab
                  ? "var(--color-primary)"
                  : "var(--color-surface)",
                color: isGroupTab ? "#FFFFFF" : neutral[600],
                fontSize: fontSize.sm,
                fontWeight: isGroupTab ? 600 : 400,
                cursor: "pointer",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              群聊
            </button>
            {teamAgentMembers.map((m) => {
              const chanId = privateChannelMap.get(m.instanceId ?? m.id);
              const isActive = chanId
                ? activeTab === `private:${chanId}`
                : false;
              const instKey = m.instanceId ?? m.id;
              // working 判定：loading key 可能是实例 id / agentId / 团队成员 id（tmm_），三路别名都查。
              const tmmAlias = team?.members?.find(
                (t) =>
                  t.agentId === m.id && t.seq === (m as { seq?: number }).seq,
              )?.id;
              const isTabLoading =
                loadingAgentIds.has(instKey) ||
                loadingAgentIds.has(m.id) ||
                (tmmAlias ? loadingAgentIds.has(tmmAlias) : false);
              // done-unread 红点：仅非 working 且有未读标记时展示；切 Tab 清除（见 handlePrivateTab）。
              const showUnread = !isTabLoading && !!unreadByInstance[instKey];
              return (
                <button
                  key={m.instanceId ?? m.id}
                  type="button"
                  data-testid={`dm-tab-private-${m.instanceId ?? m.id}`}
                  data-active={isActive ? "true" : "false"}
                  onClick={() => handlePrivateTab(m.instanceId ?? m.id)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: space.xs,
                    padding: `${space.xs}px ${space.md}px`,
                    borderRadius: radius.pill,
                    border: `1px solid ${isActive ? "var(--color-primary)" : neutral[200]}`,
                    backgroundColor: isActive
                      ? "var(--color-primary)"
                      : "var(--color-surface)",
                    color: isActive ? "#FFFFFF" : neutral[600],
                    fontSize: fontSize.sm,
                    fontWeight: isActive ? 600 : 400,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <span>私聊: {m.name}</span>
                  {isTabLoading ? (
                    <span
                      data-testid={`dm-tab-loading-${instKey}`}
                      role="status"
                      aria-label={`${m.name} 回复中`}
                      style={{
                        width: space.md,
                        height: space.md,
                        borderRadius: "50%",
                        border: `2px solid ${neutral[300]}`,
                        borderTopColor: "currentColor",
                        animation: "dm-tab-spin 0.8s linear infinite",
                        flexShrink: 0,
                      }}
                    />
                  ) : showUnread ? (
                    <span
                      data-testid={`dm-tab-unread-${instKey}`}
                      aria-label={`${m.name} 有新回复`}
                      style={{
                        width: space.sm,
                        height: space.sm,
                        borderRadius: "50%",
                        backgroundColor: "var(--color-danger-text)",
                        flexShrink: 0,
                      }}
                      // tokens.ts 无 danger/error 语义 token：沿用本文件既有错误红 #DC2626（发送失败/加载失败同色）。
                    />
                  ) : null}
                </button>
              );
            })}
          </div>

          <div
            style={{
              position: "relative",
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {canManageSpace && organizing && (
              <div
                data-testid="session-organize-bar"
                style={{
                  flexShrink: 0,
                  padding: `${space.xs}px ${space.xl}px`,
                  borderBottom: `1px solid ${neutral[200]}`,
                  backgroundColor:
                    "color-mix(in srgb, var(--color-primary) 6%, transparent)",
                  display: "flex",
                  alignItems: "center",
                  gap: space.md,
                  ...baseFont,
                }}
              >
                <span
                  style={{
                    fontSize: fontSize.xs,
                    color:
                      selectedIds.size > 0
                        ? "var(--color-accent-text)"
                        : neutral[500],
                    whiteSpace: "nowrap",
                  }}
                >
                  已选 {selectedIds.size} 条 · 物理删除不可恢复
                </span>
                <button
                  type="button"
                  data-testid="session-organize-delete-selected"
                  disabled={
                    selectedIds.size === 0 || deleteSelectedMut.isPending
                  }
                  onClick={() => setConfirmDeleteSelected(true)}
                  style={{
                    padding: `${space.xs}px ${space.md}px`,
                    borderRadius: radius.pill,
                    border: "none",
                    backgroundColor:
                      selectedIds.size > 0
                        ? "var(--color-danger-text)"
                        : neutral[200],
                    color: selectedIds.size > 0 ? "#fff" : neutral[500],
                    cursor: selectedIds.size > 0 ? "pointer" : "default",
                    fontSize: fontSize.xs,
                    whiteSpace: "nowrap",
                  }}
                >
                  删除选中
                </button>
                <button
                  type="button"
                  data-testid="session-organize-clear-all"
                  disabled={clearAllMut.isPending}
                  onClick={() => setConfirmClearAll(true)}
                  style={{
                    padding: `${space.xs}px ${space.md}px`,
                    borderRadius: radius.pill,
                    border:
                      "1px solid color-mix(in srgb, var(--color-danger-text) 35%, transparent)",
                    backgroundColor: "transparent",
                    color: "var(--color-danger-text)",
                    cursor: clearAllMut.isPending ? "default" : "pointer",
                    fontSize: fontSize.xs,
                    fontWeight: 500,
                    fontFamily: fontFamily.body,
                    whiteSpace: "nowrap",
                  }}
                >
                  {clearAllMut.isPending
                    ? "清空中…"
                    : "清理所有（群聊 + 各 Agent 会话）"}
                </button>
                <span
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    whiteSpace: "nowrap",
                  }}
                >
                  在右侧刻度条拖动框选可批量选中一段时间
                </span>
                {organizeError && (
                  <span
                    role="alert"
                    style={{
                      fontSize: fontSize.xs,
                      color: "var(--color-danger-text)",
                    }}
                  >
                    {organizeError}
                  </span>
                )}
              </div>
            )}
            <MessageNavigator
              scrollRef={listRef}
              anchors={navAnchors}
              measureKey={`${messages.length}:${isMemberView ? "m" : "g"}`}
              selectionMode={organizing}
              selectedIds={selectedIds}
              onBrush={handleOrganizeBrush}
            />
            <div
              data-testid="chat-message-list"
              ref={listRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottomRef.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 120;
              }}
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                padding: compactHeight ? space.lg : space.xl,
                display: "flex",
                flexDirection: "column",
                gap: compactHeight ? space.md : space.lg,
              }}
            >
              <div
                style={{ display: "flex", alignItems: "center", gap: space.md }}
              >
                <span
                  style={{ flex: 1, height: 1, backgroundColor: neutral[200] }}
                />
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  {isMemberView
                    ? `成员过程 · ${nameByStateKey.get(filterMemberId ?? "") ?? "该成员"}的完整会话（含思考与工具）`
                    : isGroupTab
                      ? "团队会话 · 历史跨任务可见"
                      : "私聊 · 仅你与该成员可见"}
                </span>
                <span
                  style={{ flex: 1, height: 1, backgroundColor: neutral[200] }}
                />
              </div>
              {showDbFallbackNotice && (
                <InlineNotice
                  testid="session-history-db-fallback-notice"
                  kind="info"
                  onClose={() => setDismissedDbFallbackKey(dbFallbackNoticeKey)}
                  closeLabel="关闭历史降级提示"
                  style={{ fontSize: fontSize.xs }}
                >
                  当前展示的是平台记录；引擎上下文未同步，可能已切换执行节点
                </InlineNotice>
              )}
              {activeMessagesQuery.isLoading ? (
                <div
                  data-testid="messages-loading"
                  aria-busy="true"
                  aria-label="消息加载中"
                  style={{ display: "flex", flexDirection: "column", gap: space.lg, paddingTop: space.sm }}
                >
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      style={{
                        display: "flex",
                        gap: space.sm,
                        justifyContent: i % 2 === 0 ? "flex-start" : "flex-end",
                      }}
                    >
                      <Skeleton width={30} height={30} radius="50%" />
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: "58%" }}>
                        <Skeleton width={72} height={10} />
                        <Skeleton width={i === 0 ? 260 : 200} height={i === 0 ? 54 : 38} radius={12} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : activeMessagesQuery.isError && messages.length === 0 ? (
                <QueryErrorState
                  testid="messages-error"
                  style={{ margin: "auto" }}
                  message={readableErrorMessage(
                    activeMessagesQuery.error,
                    "加载消息失败，请重试",
                  )}
                  onRetry={() => void activeMessagesQuery.refetch()}
                />
              ) : messages.length === 0 ? (
                <div
                  style={{
                    margin: "auto",
                    color: neutral[500],
                    fontSize: fontSize.sm,
                  }}
                >
                  {isMemberView
                    ? "该成员暂无会话记录"
                    : isGroupTab
                      ? "还没有消息，@ 一位成员开始协作"
                      : "还没有消息"}
                </div>
              ) : null}
              {nextCursor && (
                <div style={{ display: "flex", justifyContent: "center" }}>
                  <button
                    type="button"
                    data-testid="chat-load-more"
                    disabled={loadingMore}
                    onClick={handleLoadMore}
                    style={{
                      padding: `${space.sm}px ${space.lg}px`,
                      borderRadius: radius.pill,
                      border: `1px solid ${neutral[200]}`,
                      background: "var(--color-surface)",
                      color: neutral[600],
                      fontSize: fontSize.sm,
                      cursor: loadingMore ? "default" : "pointer",
                      opacity: loadingMore ? 0.6 : 1,
                    }}
                  >
                    {" "}
                    {loadingMore ? "加载中…" : "加载更多历史消息"}
                  </button>
                </div>
              )}
              {(() => {
                /**
                 * 成员视角：**跨轮累积过程**，遇到正文才成组。
                 *
                 * 用户要的布局（2026-11-11 反馈）：不要顶部单独一条汇总，而是
                 * 「一段连续过程 → 就近聚合成一个折叠组」，遇到正文就断开、后面新起一组。
                 * 这样组数 = 正文块数（而非轮次数），既降噪又贴着正文。
                 */
                const pendingProc: unknown[] = [];
                /** 一段过程片段 = 一个独立折叠组；正文前后的过程各自成组，不跨正文累加。 */
                const renderProcess = (agg: unknown[], keySuffix: string) => {
                  if (!isMemberView || agg.length === 0) return null;
                  return streamStyle === "dsh" ? (
                    <MemberProcessAggregate
                      key={`agg-${keySuffix}`}
                      parts={agg}
                    />
                  ) : (
                    <MsgParts
                      key={`agg-${keySuffix}`}
                      parts={agg}
                      variant="bubble"
                      processOnly
                      messageStatus="sent"
                      role="developer"
                      streaming={false}
                    />
                  );
                };
                const flushProc = (keySuffix: string) =>
                  renderProcess(
                    pendingProc.splice(0, pendingProc.length),
                    keySuffix,
                  );
                return messages.map((msg, index) => {
                  // 成员视角已切换数据源到该成员的会话历史（含其思考/工具过程），
                  // 不再需要按 sender 做客户端过滤——那样只会得到群聊消息的子集。
                  // B2 连续分组：仅与上一条比较，不重排、不过滤数据源
                  const grouped = isGroupedWithPrevious(
                    index > 0 ? messages[index - 1] : undefined,
                    msg,
                  );
                  // B3 跨天分隔：只在本地日键变化的那一条之前插入，消息顺序与数据源不动
                  const separatorKey = dateSeparatorFlagsByIndex[index]
                    ? localDateKey(msg.createdAt)
                    : null;
                  /**
                   * 跨天分隔节点：从 withSeparator 内单独抽出——被合并跳过的 system 消息
                   * （见下方 system 分支）若恰好是跨天点，仍能渲染分隔线；判定仍按原始
                   * index 的 dateSeparatorFlagsByIndex，index 语义不变。
                   */
                  const dateSeparatorNode = separatorKey ? (
                    <div
                      key={`date-separator-${msg.id}`}
                      data-testid="chat-date-separator"
                      data-date-key={separatorKey}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: space.md,
                        margin: `${space.xs}px ${space.sm}px`,
                        padding: `${space.xs}px ${space.sm}px`,
                        backgroundColor: neutral[50],
                        ...baseFont,
                      }}
                    >
                      <span
                        style={{
                          flex: 1,
                          height: 1,
                          backgroundColor: neutral[200],
                        }}
                      />
                      <span
                        style={{
                          fontSize: messageFontSize.meta,
                          color: neutral[500],
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatDateSeparatorLabel(separatorKey)}
                      </span>
                      <span
                        style={{
                          flex: 1,
                          height: 1,
                          backgroundColor: neutral[200],
                        }}
                      />
                    </div>
                  ) : null;
                  const withSeparator = (
                    node: React.ReactElement,
                  ): React.ReactNode => {
                    /**
                     * 锚点容器：右侧导航按 `data-msg-nav-id` 量取每条消息的真实位置。
                     * 用普通 div（不用 display:contents）——导航要 getBoundingClientRect，
                     * 而 contents 元素没有布局盒，量不出位置。
                     */
                    const anchored = (
                      <div
                        key={msg.id}
                        data-msg-nav-id={msg.id}
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          minWidth: 0,
                        }}
                      >
                        {organizing && (
                          <label
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: space.sm,
                              padding: `${space.xs}px ${space.md}px`,
                              fontSize: fontSize.xs,
                              color: neutral[500],
                              cursor: "pointer",
                            }}
                          >
                            <input
                              type="checkbox"
                              data-testid="session-organize-check"
                              checked={selectedIds.has(msg.id)}
                              onChange={(e) => {
                                setSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(msg.id);
                                  else next.delete(msg.id);
                                  return next;
                                });
                              }}
                            />
                            {new Date(msg.createdAt).toLocaleString("zh-CN")}
                          </label>
                        )}
                        {node}
                      </div>
                    );
                    /**
                     * 轮次分组：**用户消息开启新一轮**（或连续用户发言的第一次），
                     * 在其前面画一条「本轮起点」分隔。
                     *
                     * 目的（用户反馈）：长会话里 user 消息是时间锚点——看不出
                     * 「哪句话触发了后面这一大段过程与结论」。分隔线把
                     * 「用户消息 → 本轮过程/正文」在视觉上圈成一组，扫一眼就知道轮次边界。
                     * 连续多条用户发言只在第一条前画（避免同一轮出现多条分隔）。
                     */
                    const isTurnStart =
                      msg.senderType === "user" &&
                      (index === 0 ||
                        messages[index - 1]?.senderType !== "user");
                    const turnDivider = isTurnStart ? (
                      <div
                        key={`turn-${msg.id}`}
                        data-testid="chat-turn-divider"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.md,
                          marginTop: compactHeight ? space.md : space.xl,
                          marginBottom: space.xs,
                        }}
                      >
                        <span
                          style={{
                            flex: 1,
                            height: 1,
                            backgroundColor: neutral[200],
                          }}
                        />
                        <span
                          style={{
                            fontSize: fontSize.xs,
                            color: neutral[500],
                            whiteSpace: "nowrap",
                          }}
                        >
                          新一轮 · {formatClockTime(msg.createdAt)}
                        </span>
                        <span
                          style={{
                            flex: 1,
                            height: 1,
                            backgroundColor: neutral[200],
                          }}
                        />
                      </div>
                    ) : null;
                    if (separatorKey === null) {
                      return turnDivider ? (
                        <React.Fragment key={msg.id}>
                          {turnDivider}
                          {anchored}
                        </React.Fragment>
                      ) : (
                        anchored
                      );
                    }
                    return (
                      <React.Fragment key={msg.id}>
                        {dateSeparatorNode}
                        {turnDivider}
                        {anchored}
                      </React.Fragment>
                    );
                  };
                  const {
                    isExternal,
                    role,
                    author,
                    initials,
                    parts,
                    isMentionMe,
                    attachments,
                    senderInstanceId,
                  } = resolveMessage(msg);
                  if (isExternal) {
                    return withSeparator(
                      <ChatBubble
                        key={msg.id}
                        text={stripExternalChannelPrefix(
                          stripInjectedContext(
                            (msg.content?.text ?? "") as string,
                          ),
                        )}
                        type="agent"
                        author={author}
                        role={undefined}
                        time={formatClockTime(msg.createdAt)}
                        senderType="external"
                        attachments={attachments}
                        resolveArtifactDoc={resolveArtifactDoc}
                        fallbackDocsHref={fallbackDocsHref}
                        initials={initials}
                      />,
                    );
                  }
                  // Agent 消息：过程片段 + 正文置底（MsgParts）；status=processing 为流式中间态。
                  // 成员/私聊视角里，其他 Agent 的私聊镜像是发给当前席位的入站指令，
                  // 语义等同 user prompt：右侧用户气泡，不显示发送方 Agent 身份。
                  const incomingAgentInstruction =
                    msg.senderType === "agent" &&
                    !!currentSeatId &&
                    !!senderInstanceId &&
                    senderInstanceId !== currentSeatId;
                  const asUserMessage =
                    msg.senderType === "user" || incomingAgentInstruction;
                  if (msg.senderType === "agent" && !incomingAgentInstruction) {
                    const secretAwaiting = secretAwaitingFor(
                      msg.senderId,
                      senderInstanceId,
                    );
                    /**
                     * 成员视角的**历史轮次**只渲染正文，剥离 reasoning/tool：
                     * 否则每个历史轮次都挂一条「过程 · 1 次工具调用 · 1 段思考」折叠行，
                     * 满屏重复的缩略信息把正文挤没（用户实测反馈）。
                     * 最新一条保留完整 parts（过程可展开），历史过程规模由顶部
                     * `member-process-summary` 汇总提示说明。
                     */
                    const isLatestMessage = index === messages.length - 1;
                    if (isMemberView) {
                      const procParts = parts.filter((x) => {
                        const t = (x as { type?: string })?.type;
                        return (
                          t === "tool" ||
                          t === "reasoning" ||
                          t === "thinking" ||
                          t === "error"
                        );
                      });
                      const textParts = parts.filter(
                        (x) => (x as { type?: string })?.type === "text",
                      );
                      if (!isLatestMessage) {
                        // 历史轮次：正文是折叠边界——正文前的过程并入前一个折叠组，
                        // 正文后的过程另起一个折叠组（此前全部累加到正文之前那一组，
                        // 导致 25 次工具调用/19 段思考挤在同一个折叠里，正文失去分隔作用）。
                        const firstTextIndex = parts.findIndex(
                          (x) => (x as { type?: string })?.type === "text",
                        );
                        const isProcessPart = (x: unknown) => {
                          const t = (x as { type?: string })?.type;
                          return (
                            t === "tool" ||
                            t === "reasoning" ||
                            t === "thinking" ||
                            t === "error"
                          );
                        };
                        const procBefore =
                          firstTextIndex < 0
                            ? procParts
                            : parts
                                .slice(0, firstTextIndex)
                                .filter(isProcessPart);
                        const procAfter =
                          firstTextIndex < 0
                            ? []
                            : parts
                                .slice(firstTextIndex + 1)
                                .filter(isProcessPart);
                        pendingProc.push(...procBefore);
                        if (textParts.length === 0) return null;
                        return withSeparator(
                          <React.Fragment key={msg.id}>
                            <MsgParts
                              parts={textParts}
                              variant={
                                isGroupTab && !isMemberView
                                  ? "bubble"
                                  : streamStyle === "dsh"
                                    ? "dsh"
                                    : "bubble"
                              }
                              messageStatus={msg.status}
                              secretAwaiting={secretAwaiting}
                              bodyText={stripInjectedContext(
                                ((
                                  msg as unknown as {
                                    content?: { text?: string };
                                  }
                                )?.content?.text ?? "") as string,
                              )}
                              author={author}
                              role={role}
                              time={formatClockTime(msg.createdAt)}
                              streaming={msg.status === "processing"}
                              isMentionMe={isMentionMe}
                              attachments={attachments}
                              resolveArtifactDoc={resolveArtifactDoc}
                              fallbackDocsHref={fallbackDocsHref}
                              grouped={grouped}
                              leadingProcess={flushProc(msg.id)}
                              initials={initials}
                            />
                            {renderProcess(procAfter, `after-${msg.id}`)}
                          </React.Fragment>,
                        );
                      }
                      // 最新一轮：历史过程聚合放在身份栏之后，再完整渲染本轮过程与正文。
                      return withSeparator(
                        <MsgParts
                          key={msg.id}
                          parts={parts}
                          variant={
                            isGroupTab && !isMemberView
                              ? "bubble"
                              : streamStyle === "dsh"
                                ? "dsh"
                                : "bubble"
                          }
                          messageStatus={msg.status}
                          secretAwaiting={secretAwaiting}
                          bodyText={stripInjectedContext(
                            ((msg as unknown as { content?: { text?: string } })
                              ?.content?.text ?? "") as string,
                          )}
                          author={author}
                          role={role}
                          time={formatClockTime(msg.createdAt)}
                          streaming={msg.status === "processing"}
                          isMentionMe={isMentionMe}
                          attachments={attachments}
                          resolveArtifactDoc={resolveArtifactDoc}
                          fallbackDocsHref={fallbackDocsHref}
                          grouped={grouped}
                          leadingProcess={flushProc(`tail-${msg.id}`)}
                          initials={initials}
                        />,
                      );
                    }
                    return withSeparator(
                      <MsgParts
                        key={msg.id}
                        parts={parts}
                        // 私聊 / 群聊「成员视角」按全局设置选 native(bubble) / dsh 变体；
                        // 群聊「全部」视角保持 bubble（数据源不同，见 richSource 注释）。
                        variant={
                          isGroupTab && !isMemberView
                            ? "bubble"
                            : streamStyle === "dsh"
                              ? "dsh"
                              : "bubble"
                        }
                        messageStatus={msg.status}
                        secretAwaiting={secretAwaiting}
                        bodyText={stripInjectedContext(
                          ((msg as unknown as { content?: { text?: string } })
                            ?.content?.text ?? "") as string,
                        )}
                        author={author}
                        role={role}
                        time={formatClockTime(msg.createdAt)}
                        streaming={msg.status === "processing"}
                        isMentionMe={isMentionMe}
                        attachments={attachments}
                        grouped={grouped}
                        initials={initials}
                      />,
                    );
                  }
                  if (msg.senderType === "system") {
                    // 连续相同的 system 消息（如批量归档逐条写入的同一句归档文案）在渲染层
                    // 合并：只渲染组内第一条，×N 徽章携带计数（见 lib/system-message-grouping）。
                    // 不写回缓存：实时 chat.message.new 到达时 messages 变化 → 重算 → 计数实时 +1。
                    const groupMeta = systemGroupMeta[index];
                    if (groupMeta?.skip) {
                      // 被合并项：不渲染气泡；但若它恰为跨天分隔点，仍渲染分隔线
                      //（判定用原始 index 的 dateSeparatorFlagsByIndex，index 语义不变）。
                      if (!dateSeparatorNode) return null;
                      return (
                        <React.Fragment key={msg.id}>
                          {dateSeparatorNode}
                        </React.Fragment>
                      );
                    }
                    const repeatCount = groupMeta?.count ?? 1;
                    // 平台在任务状态机节点写入的 system 消息：短的（「任务已开始，主 Agent：x」）
                    // 一行就够，保持原气泡观感；长的（任务 brief 200+ 字）按气泡铺开会变成
                    // 一个压过 agent 回复的大灰块，故改用「一行标记 + 点击展开」。
                    const systemText = ((
                      msg as unknown as { content?: { text?: string } }
                    )?.content?.text ?? "") as string;
                    return withSeparator(
                      systemText.length > SYSTEM_MARKER_COLLAPSE_THRESHOLD ? (
                        <SystemMarker
                          key={msg.id}
                          text={systemText}
                          time={formatClockTime(msg.createdAt)}
                          repeatCount={repeatCount}
                        />
                      ) : (
                        <ChatBubble
                          key={msg.id}
                          text={systemText}
                          type="system"
                          time={formatClockTime(msg.createdAt)}
                          repeatCount={repeatCount}
                        />
                      ),
                    );
                  }
                  {
                    const rawText = (msg.content?.text ?? "") as string;
                    const cleaned = stripInjectedContext(rawText);
                    /**
                     * 纯「注入上下文」消息（如 worker 每次派发拼进去的【团队上下文】）
                     * 剥离后为空 ⇒ **整条不渲染**。
                     *
                     * 为什么必须隐藏整条：底层会话里每个 user 轮次都会带一段这类注入，
                     * 全部展示会让成员视角被同一段背景说明刷屏（本地实测 5 条重复），
                     * 而它本是只该进模型上下文的噪音。真实用户消息与派发通知不受影响。
                     */
                    if (
                      shouldHideInjectedOnlyMessage(
                        rawText,
                        cleaned,
                        attachments.length,
                      )
                    )
                      return null;
                    return withSeparator(
                      <ChatBubble
                        key={msg.id}
                        text={cleaned}
                        type={asUserMessage ? "user" : "agent"}
                        author={asUserMessage ? undefined : author}
                        role={asUserMessage ? undefined : role}
                        time={formatClockTime(msg.createdAt)}
                        isMentionMe={isMentionMe}
                        attachments={attachments}
                        resolveArtifactDoc={resolveArtifactDoc}
                        fallbackDocsHref={fallbackDocsHref}
                        initials={asUserMessage ? undefined : initials}
                        status={msg.status}
                      />,
                    );
                  }
                });
              })()}
              {!hideInlineStatus && effectiveLoadingLabel && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                  }}
                >
                  <LoadingIndicator label={effectiveLoadingLabel} />
                  {/* P5：用户主动停止本轮（不是重置会话） */}
                  <button
                    type="button"
                    data-testid="session-abort"
                    aria-label="停止当前回合"
                    disabled={abortMutation.isPending}
                    onClick={() => abortMutation.mutate(undefined)}
                    style={{
                      padding: `${space.xs}px ${space.md}px`,
                      borderRadius: radius.pill,
                      border: "1px solid rgba(220,38,38,0.35)",
                      backgroundColor: "rgba(220,38,38,0.06)",
                      color: "var(--color-danger-text)",
                      fontSize: fontSize.sm,
                      cursor: abortMutation.isPending ? "default" : "pointer",
                      opacity: abortMutation.isPending ? 0.6 : 1,
                      flexShrink: 0,
                    }}
                  >
                    {abortMutation.isPending ? "停止中…" : "停止"}
                  </button>
                </div>
              )}
              {errorLabel && (
                <MsgError
                  kind={errorLabel.kind}
                  detail={errorLabel.detail}
                  time={formatClockTime(new Date().toISOString())}
                />
              )}
              {/* B12：瞬态 session 状态行复用 LoadingIndicator 的容器（testid=session-status，指示点 testid=session-status-dots）；仍在 messages.map 之外追加，不进消息数组。 */}
              {!hideInlineStatus && effectiveSessionLabel && (
                <LoadingIndicator
                  label={effectiveSessionLabel}
                  testid="session-status"
                  dotsTestId="session-status-dots"
                />
              )}
            </div>
          </div>

          <div
            className="chat-composer"
            style={{
              position: "relative",
              padding: compactHeight
                ? `${space.sm}px ${space.lg}px`
                : `${space.md}px ${space.xl}px`,
              backgroundColor: "var(--color-surface)",
              borderTop: `1px solid ${neutral[200]}`,
            }}
          >
            {sendError && (
              <div
                data-testid="team-session-send-error"
                role="alert"
                style={{
                  ...(compactHeight
                    ? {
                        position: "absolute",
                        left: 16,
                        right: 16,
                        bottom: "calc(100% + 6px)",
                        zIndex: 35,
                        boxShadow: "0 8px 24px rgba(15,23,42,.16)",
                      }
                    : { marginBottom: space.sm }),
                  padding: `${space.xs}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: "1px solid rgba(220,38,38,0.35)",
                  backgroundColor: "rgba(220,38,38,0.06)",
                  color: "var(--color-danger-text)",
                  fontSize: fontSize.sm,
                }}
              >
                发送失败：{sendError}
              </div>
            )}
            {!compactHeight && isGroupTab && mentionable.length > 0 && (
              <div
                data-testid="chat-quick-commands"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.xs,
                  flexWrap: "wrap",
                  marginBottom: space.sm,
                }}
              >
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  快捷：
                </span>
                {mentionable.slice(0, 3).map((m) => (
                  <button
                    key={`${m.id}-${m.instanceId ?? ""}`}
                    type="button"
                    onClick={() =>
                      setInput((prev) => `${prev}${prev ? " " : ""}@${m.name} `)
                    }
                    style={{
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: "var(--color-accent-text)",
                      borderRadius: radius.pill,
                      padding: "1px 8px",
                      fontSize: fontSize.xs,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    @{m.name}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setInput((prev) => `${prev}${prev ? " " : ""}@all `)
                  }
                  style={{
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: "var(--color-warn-text)",
                    borderRadius: radius.pill,
                    padding: "1px 8px",
                    fontSize: fontSize.xs,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  @all 通知
                </button>
                {delivered && (
                  <span
                    data-testid="chat-delivered-toast"
                    style={{
                      marginLeft: "auto",
                      fontSize: fontSize.xs,
                      color: "var(--color-accent-text)",
                    }}
                  >
                    ✓ 已送达
                  </span>
                )}
              </div>
            )}
            <MessageInput
              ref={messageInputRef}
              value={input}
              onChange={setInput}
              onSend={handleSend}
              mentionable={mentionable}
              sending={sendMutation.isPending}
              compact={compactHeight}
              taskId={panelTaskActive ? panelTask!.id : undefined}
              placeholder={
                isGroupTab
                  ? "输入消息，@ 成员或 @all 广播…"
                  : `发送私聊给 ${teamAgentMembers.find((m) => `private:${privateChannelMap.get(m.instanceId ?? m.id)}` === activeTab)?.name ?? "私聊对象"}…`
              }
            />
            {!compactHeight && (
              <div
                style={{
                  marginTop: space.xs,
                  fontSize: fontSize.xs,
                  color: neutral[500],
                }}
              >
                按团队复用 · 群聊消息按当前任务分区归属 {team.name}
              </div>
            )}
          </div>
        </div>

        {!hideRightPanel && (
          <>
            {isMobile ? (
              taskPanel.collapsed ? null : (
                <>
                  <div
                    className="panel-mobile-backdrop"
                    aria-hidden
                    onClick={taskPanel.collapse}
                    style={{
                      position: "absolute",
                      inset: 0,
                      zIndex: 60,
                      backgroundColor: "rgba(15,23,42,0.42)",
                    }}
                  />
                  <div
                    data-testid="task-panel"
                    style={{
                      position: "absolute",
                      top: 0,
                      right: 0,
                      bottom: 0,
                      zIndex: 61,
                      width: "min(94vw, 420px)",
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                      backgroundColor: "var(--color-surface)",
                      borderLeft: `1px solid ${neutral[200]}`,
                      boxShadow: "-10px 0 30px rgba(15,23,42,.2)",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        flexShrink: 0,
                        padding: "6px 8px",
                        borderBottom: `1px solid ${neutral[100]}`,
                      }}
                    >
                      <button
                        type="button"
                        data-testid="task-panel-mobile-close"
                        aria-label="关闭任务面板"
                        onClick={taskPanel.collapse}
                        style={{
                          padding: "4px 10px",
                          borderRadius: 8,
                          border: `1px solid ${neutral[200]}`,
                          backgroundColor: "var(--color-surface)",
                          color: neutral[600],
                          fontSize: 12,
                          cursor: "pointer",
                        }}
                      >
                        关闭 ✕
                      </button>
                    </div>
                    <div style={{ flex: 1, minHeight: 0, overflow: "auto", display: "flex", flexDirection: "column" }}>
                                        <TaskRightTabs
                    team={team}
                    task={panelTask}
                    taskId={panelTask?.id ?? ""}
                    selectedTaskId={effectivePanelTaskId}
                    onSelectTask={handleSelectPanelTask}
                    onOpenTaskDetail={(tid: string) => {
                      setTaskDetailTaskId(tid);
                      setTaskDetailOpen(true);
                    }}
                    artifactsQuery={artifactsQuery}
                    artifactFilters={artifactFilters}
                    onArtifactFiltersChange={(patch) =>
                      setArtifactFilters((prev) => ({ ...prev, ...patch }))
                    }
                    issuesQuery={issuesQuery}
                    issueFilters={issueFilters}
                    onIssueFiltersChange={(patch) =>
                      setIssueFilters((prev) => ({ ...prev, ...patch }))
                    }
                    agents={panelAgentMembers}
                    onEditTaskInfo={() => setTaskEditOpen(true)}
                    onOpenArtifacts={() =>
                      router.push(`/docs?teamId=${teamId}`)
                    }
                    onOpenIssues={() =>
                      router.push(
                        panelTask?.id
                          ? `/issues?teamId=${teamId}&taskId=${panelTask.id}`
                          : `/tasks?teamId=${teamId}`,
                      )
                    }
                    onToggleManagedMode={(v: boolean) => {
                      if (!managedModeMutation.isPending)
                        managedModeMutation.mutate(v);
                    }}
                    organizeMode={organizing}
                    onOrganizeModeChange={
                      canManageSpace ? onOrganizeModeChange : undefined
                    }
                    onOpenIssueDetail={(issueId: string) =>
                      setDetailIssueId(issueId)
                    }
                    onOpenArtifactDoc={(a: ArtifactItem) => {
                      const items = (artifactsQuery.data?.items ?? []) as {
                        id: string;
                        title: string;
                      }[];
                      if (panelTask)
                        router.push(
                          `/docs/${panelTask.id}?doc=${docIdFor(a.title, a.id, items)}`,
                        );
                    }}
                  />
                    </div>
                  </div>
                </>
              )
            ) : taskPanel.collapsed ? (
              <PanelExpandRail
                side="right"
                label="展开任务面板"
                hint="团队/任务"
                testId="task-panel-rail"
                onExpand={taskPanel.expand}
              />
            ) : (
              <>
                <PanelGutter
                  side="right"
                  testId="task-panel-gutter"
                  label="调整任务面板宽度"
                  width={taskPanel.width}
                  onResizeStart={taskPanel.onResizeStart}
                  onNudge={taskPanel.nudge}
                  onCollapse={taskPanel.collapse}
                />

                {/* 右侧双 Tab（团队 / 任务，团队常显，任务有当前任务时显示） */}
                <div
                  data-testid="task-panel"
                  style={{
                    width: taskPanel.width,
                    flexShrink: 0,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "column",
                    overflow: "hidden",
                    backgroundColor: "var(--color-surface)",
                    borderLeft: `1px solid ${neutral[200]}`,
                  }}
                >
                                    <TaskRightTabs
                    team={team}
                    task={panelTask}
                    taskId={panelTask?.id ?? ""}
                    selectedTaskId={effectivePanelTaskId}
                    onSelectTask={handleSelectPanelTask}
                    onOpenTaskDetail={(tid: string) => {
                      setTaskDetailTaskId(tid);
                      setTaskDetailOpen(true);
                    }}
                    artifactsQuery={artifactsQuery}
                    artifactFilters={artifactFilters}
                    onArtifactFiltersChange={(patch) =>
                      setArtifactFilters((prev) => ({ ...prev, ...patch }))
                    }
                    issuesQuery={issuesQuery}
                    issueFilters={issueFilters}
                    onIssueFiltersChange={(patch) =>
                      setIssueFilters((prev) => ({ ...prev, ...patch }))
                    }
                    agents={panelAgentMembers}
                    onEditTaskInfo={() => setTaskEditOpen(true)}
                    onOpenArtifacts={() =>
                      router.push(`/docs?teamId=${teamId}`)
                    }
                    onOpenIssues={() =>
                      router.push(
                        panelTask?.id
                          ? `/issues?teamId=${teamId}&taskId=${panelTask.id}`
                          : `/tasks?teamId=${teamId}`,
                      )
                    }
                    onToggleManagedMode={(v: boolean) => {
                      if (!managedModeMutation.isPending)
                        managedModeMutation.mutate(v);
                    }}
                    organizeMode={organizing}
                    onOrganizeModeChange={
                      canManageSpace ? onOrganizeModeChange : undefined
                    }
                    onOpenIssueDetail={(issueId: string) =>
                      setDetailIssueId(issueId)
                    }
                    onOpenArtifactDoc={(a: ArtifactItem) => {
                      const items = (artifactsQuery.data?.items ?? []) as {
                        id: string;
                        title: string;
                      }[];
                      if (panelTask)
                        router.push(
                          `/docs/${panelTask.id}?doc=${docIdFor(a.title, a.id, items)}`,
                        );
                    }}
                  />
                </div>
              </>
            )}
          </>
        )}

        {/* 任务信息编辑弹窗 */}
        {panelTask ? (
          <TaskInfoEditModal
            task={panelTask}
            open={taskEditOpen}
            onClose={() => setTaskEditOpen(false)}
            onSaved={() => {
              queryClient.invalidateQueries({
                queryKey: ["task", effectivePanelTaskId],
                exact: true,
              });
              queryClient.invalidateQueries({
                queryKey: ["team", teamId],
                exact: true,
              });
            }}
          />
        ) : null}

        {/* 任务详情抽屉（替代已删除的 /tasks/:id 路由页） */}
        {taskDetailTaskId && taskDetailOpen ? (
          <TaskDetailDrawer
            taskId={taskDetailTaskId}
            onClose={() => setTaskDetailOpen(false)}
          />
        ) : null}

        {/* Issue 详情弹窗 */}
        <IssueDetailModal
          issueId={detailIssueId}
          open={!!detailIssueId}
          onClose={() => setDetailIssueId(null)}
          agents={issueModalAgents}
          onChanged={() =>
            queryClient.invalidateQueries({
              queryKey: ["task-issues", effectivePanelTaskId],
            })
          }
        />

        {/* Agent 提问/权限确认弹窗 */}
        <QuestionModal
          open={!!pendingQuestion}
          question={pendingQuestion}
          submitting={questionSubmitting}
          onClose={() => {
            const closingId = pendingQuestion?.id;
            setQuestionQueue((prev) =>
              closingId ? prev.filter((q) => q.id !== closingId) : prev,
            );
          }}
          onSubmit={handleQuestionSubmit}
        />

        <ConfirmDialog
          open={confirmDeleteSelected}
          testid="confirm-delete-selected-messages"
          title="删除选中消息"
          description={`确认物理删除选中的 ${selectedIds.size} 条消息？此操作不可恢复。`}
          confirmLabel="删除选中"
          pendingLabel="删除中…"
          submitting={deleteSelectedMut.isPending}
          onClose={() => {
            if (!deleteSelectedMut.isPending) setConfirmDeleteSelected(false);
          }}
          onConfirm={() => deleteSelectedMut.mutate()}
        />
        <ConfirmDialog
          open={confirmClearAll}
          testid="confirm-clear-all-messages"
          title="清理所有群聊消息"
          description="将物理删除该群全部消息，并删除该团队各 Agent 在 vteam 的会话记录（轮次一并删除，只删不建）；不影响成员私聊，也不删除 opencode 侧会话。此操作不可恢复。"
          confirmLabel="清理所有"
          pendingLabel="清空中…"
          submitting={clearAllMut.isPending}
          onClose={() => {
            if (!clearAllMut.isPending) setConfirmClearAll(false);
          }}
          onConfirm={() => clearAllMut.mutate()}
        />

        {/* 拖入文件提示层：仅文件拖拽时出现，pointerEvents=none 不挡住 drop 命中测试 */}
        {fileDragActive && (
          <div
            data-testid="team-session-drop-overlay"
            aria-hidden
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 40,
              pointerEvents: "none",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                "color-mix(in srgb, var(--color-primary) 10%, transparent)",
              backdropFilter: "blur(1px)",
            }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.xl}px ${space.xxl}px`,
                borderRadius: radius.lg,
                border: "2px dashed var(--color-primary)",
                backgroundColor: "var(--color-surface)",
                boxShadow: shadow.md,
                ...baseFont,
              }}
            >
              <span style={{ fontSize: 28, lineHeight: 1 }} aria-hidden>
                📎
              </span>
              <span
                style={{
                  fontSize: fontSize.lg,
                  fontWeight: 600,
                  color: neutral[800],
                }}
              >
                松开即可上传
              </span>
              <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>
                支持一次拖入多个文件 · 单个文件不超过 20MB · 最多 10 个
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
