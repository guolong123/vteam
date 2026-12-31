"use client";

/**
 * 会话页 /chat（微信式布局，P2 前端骨架）
 * =============================================
 * - 左侧：GET /conversations 聚合列表（群聊 + 成员平铺、类型徽章、未读、置顶排序由服务端给出）。
 * - 中间：消息区。群聊显示群头 + 成员切换条（当前仅高亮，不做过滤）；私聊显示成员头。
 * - 右侧：群聊显示群信息/成员；私聊显示成员信息（GET /members/:id）。
 * - 消息：复用既有 ChatBubble / MsgParts / SystemMarker；历史用 /channels/:id/messages，
 *   发送用 /channels/:id/messages（POST）。SSE 订阅与未读清零（PATCH /channels/:id/read）
 *   留到下一步接入，当前 5s 轮询兜底。
 * - 路由：/chat?c=group:<teamId> | dm:<memberId>；URL 驱动选中态，可刷新/分享。
 */
import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import Link from "next/link";
import { useRealtimeEvents } from "@/hooks/use-realtime";
import { useFocusTrap } from "@/hooks/use-focus-trap";
import { api } from "@/lib/api";
import { isApiError, readableErrorMessage } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { AgentAvatar, ChatBubble, QueryErrorState, SearchableSelect, Skeleton } from "@/src/components/ui";
import { MsgParts } from "@/src/components/chat";
import {
  conversationsApi,
  type ConversationItemDto,
} from "@/src/api/conversations";
import {
  membersApi,
  type MemberDetailDto,
  type MemberDto,
} from "@/src/api/members";
import { externalUsersApi } from "@/src/api/external-users";
import { teamsApi, type TeamDto, type TeamMemberDto } from "@/src/api/teams";
import { agentRolesApi } from "@/src/api/agent-roles";
import { fetchAllAvailableModels } from "@/src/api/models";
import { sessionsApi, type MigrateWorkerResult } from "@/src/api/sessions";
import { stripInjectedContext } from "@/lib/strip-injected-context";
import { stripExternalChannelPrefix } from "@/lib/strip-external-channel";
import {
  resolveMemberPresence,
  PRESENCE_COLOR,
  type MemberPresence,
} from "@/lib/member-presence";
import { TeamSessionView } from "@/src/features/team-session/TeamSessionView";
import {
  PanelExpandRail,
  PanelGutter,
  PanelShell,
} from "@/src/components/layout";
import { useSidePanel } from "@/src/hooks/use-side-panel";
import { useIsMobile } from "@/src/components/auth/BrandPanel";
import { useConfirmDialog } from "@/src/hooks/use-confirm-dialog";
import { useChatCompact } from "@/src/hooks/use-chat-compact";
import {
  ExternalUserConversation,
  ExternalUserList,
  ExternalUserProfilePanel,
} from "@/src/features/external-users";
import {
  type RoleKey,
  ROLE_KEYS,
  roles,
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import { formatClockTime } from "@/lib/datetime-format";

interface ChatMessage {
  id: string;
  channelId: string;
  senderType: string;
  senderId: string | null;
  senderInstanceId?: string | null;
  content: { text?: string; parts?: unknown[] } | string | null;
  status?: string;
  createdAt: string;
}

function toRoleKey(key: string | null | undefined): RoleKey {
  return key && (ROLE_KEYS as readonly string[]).includes(key)
    ? (key as RoleKey)
    : "developer";
}

/**
 * ["conversations"] 失效合并：SSE 消息、发送、已读、建私聊等高频入口共享 1s 尾沿防抖，
 * 避免一次消息到达触发多次会话列表重取（尤其 SSE onMessage + markReadMutation 双触发）。
 */
const conversationsInvalidateTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function invalidateConversationsDebounced(queryClient: QueryClient): void {
  const key = "conversations";
  const existing = conversationsInvalidateTimers.get(key);
  if (existing) clearTimeout(existing);
  conversationsInvalidateTimers.set(
    key,
    setTimeout(() => {
      conversationsInvalidateTimers.delete(key);
      queryClient.invalidateQueries({ queryKey: ["conversations"] });
    }, 1000),
  );
}

/**
 * 席位/成员运行状态缓存失效合并：SSE session.updated / agent.status 高频事件
 * 按 queryKey 分组共享 1s 尾沿防抖，避免连续状态变更触发重复重取。
 */
const statusInvalidateTimers = new Map<string, ReturnType<typeof setTimeout>>();

function invalidateStatusDebounced(
  queryClient: QueryClient,
  queryKey: QueryKey,
): void {
  const key = JSON.stringify(queryKey);
  const existing = statusInvalidateTimers.get(key);
  if (existing) clearTimeout(existing);
  statusInvalidateTimers.set(
    key,
    setTimeout(() => {
      statusInvalidateTimers.delete(key);
      queryClient.invalidateQueries({ queryKey });
    }, 1000),
  );
}

function ChatPageContent() {
  const user = useAuthStore((s) => s.user);
  const router = useRouter();
  const isMobile = useIsMobile();
  const [mobileConvOpen, setMobileConvOpen] = useState(false);
  const mobileHeaderBtnStyle: CSSProperties = {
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
    fontFamily: fontFamily.body,
  };
  const mobileInfoBtnStyle: CSSProperties = {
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
    whiteSpace: "nowrap",
  };
  const searchParams = useSearchParams();
  const selected = searchParams.get("c") ?? "";
  const queryClient = useQueryClient();
  const resetConfirm = useConfirmDialog();
  const [input, setInput] = useState("");
  /** 群聊历史整理开关（放在群头，不额外占一行）。 */
  const [organizing, setOrganizing] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [showDmPicker, setShowDmPicker] = useState(false);
  const [dmSearch, setDmSearch] = useState("");
  const [search, setSearch] = useState("");
  // 外部用户是第 4 个 Tab：直接打开 ?c=external:<id> 时初始就落在该 Tab。
  const [convFilter, setConvFilter] = useState<
    "all" | "group" | "dm" | "external"
  >(() =>
    selected.startsWith("dm:")
      ? "dm"
      : selected.startsWith("external:")
        ? "external"
        : "group",
  );
  const [filterMemberId, setFilterMemberId] = useState<string | null>(null);
  const compactHeight = useChatCompact(900);
  /** 右栏固定为完整任务面板；精简模式入口已下线（保留类型/分支兼容旧链接）。 */
  const [rightPanelMode] = useState<"full" | "compact">("full");
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [groupName, setGroupName] = useState("");
  const newGroupModalRef = useFocusTrap<HTMLDivElement>(showNewGroup, () => setShowNewGroup(false));
  const dmPickerModalRef = useFocusTrap<HTMLDivElement>(showDmPicker, () => setShowDmPicker(false));
  const [groupMemberIds, setGroupMemberIds] = useState<string[]>([]);
  const [groupMainMemberId, setGroupMainMemberId] = useState<string | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
      }
    },
    [],
  );
  /**
   * 会话列表（左栏）：可拖拽调宽 + 可收起（2026-11-18 小屏适配）。
   * 小屏默认收起，让中间聊天区先拿到空间；用户手动切过后按用户选择持久化。
   */
  const convPanel = useSidePanel({
    storageKey: "chat-conversation-list-width",
    defaultWidth: 300,
    min: 220,
    max: 460,
    direction: "normal",
    compactBreakpoint: 1100,
  });
  /** 右侧信息栏（群信息/成员信息/外部用户资料）：同样可拖拽 + 可收起。 */
  const rightSidePanel = useSidePanel({
    storageKey: "chat-right-panel-width",
    defaultWidth: 300,
    min: 240,
    max: 520,
    direction: "inverse",
    // 1180 而非 1280：标准 1280 桌面上两块面板保持展开（既有 e2e 与用户习惯不变），
    // 900~1180 这类小屏才默认收起右栏，把空间还给聊天区。
    compactBreakpoint: 1180,
  });

  const conversationsQuery = useQuery({
    queryKey: ["conversations"],
    queryFn: () => conversationsApi.list(),
    enabled: !!user?.id,
    refetchInterval: 30_000,
  });
  const items = useMemo(
    () => conversationsQuery.data?.items ?? [],
    [conversationsQuery.data],
  );

  // 外部用户目录（契约 3.3.4）：左侧「外部用户」Tab 的数据源；
  // 入站消息会自动新增/推进目录，30s 轮询兜底（与群聊消息轮询对齐）。
  const externalUsersQuery = useQuery({
    queryKey: ["external-users", "chat"],
    queryFn: () => externalUsersApi.list({ page: 1, pageSize: 100 }),
    enabled: !!user?.id,
    refetchInterval: 30_000,
  });
  const externalUsers = useMemo(
    () => externalUsersQuery.data?.items ?? [],
    [externalUsersQuery.data],
  );
  const externalTotal = externalUsersQuery.data?.total ?? 0;
  /** 外部用户目录 id→最新姓名：群聊身份行按 externalUserId 取，避免显示入站时的旧展示名。 */
  const externalUserNameById = useMemo(
    () => Object.fromEntries(externalUsers.map((u) => [u.id, u.name])),
    [externalUsers],
  );

  // 无选中会话时自动落到第一条（仅替换 URL，不新增历史栈）。
  useEffect(() => {
    if (selected || items.length === 0) return;
    // 用户已经切到「外部用户」Tab 时不要再强选会话：目录和会话是两个浏览面，
    // 自动选中会经下方 URL→Tab 同步 effect 把 Tab 弹回「群聊」，外部用户列表
    // 随之卸载（e2e 实测：点行瞬间元素被 detach、点了没反应）。切回群聊/成员
    // Tab 时 convFilter 变化会重新触发本 effect，自动选中照旧。
    if (convFilter === "external") return;
    // 默认落在群聊（成员多时「全部」列表过长）；没有群时再退第一条。
    const first =
      convFilter === "group"
        ? (items.find((i) => i.type === "group") ?? items[0])
        : items[0];
    router.replace(`/chat?c=${encodeURIComponent(first.id)}`);
  }, [items, selected, router, convFilter]);

  // 只在「URL 选中会话发生变化」时同步左侧 Tab（直接打开 dm 链接、+私聊/建群跳转）。
  // 不能依赖 convFilter：用户手动点「群聊」Tab 时 selected 仍是旧 DM，会被立刻切回「成员」，
  // 表现为群聊 Tab 一点就弹回去、群聊点不开。
  const prevSelectedRef = useRef(selected);
  useEffect(() => {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selected;
    if (!selected || prev === selected) return;
    if (selected.startsWith("dm:")) setConvFilter("dm");
    else if (selected.startsWith("group:")) setConvFilter("group");
    else if (selected.startsWith("external:")) setConvFilter("external");
    if (isMobile) setMobileConvOpen(false);
  }, [selected, isMobile]);

  /** 外部用户选中态：?c=external:<id>（"external:" 共 9 个字符）。 */
  const externalUserId = selected.startsWith("external:")
    ? selected.slice("external:".length)
    : "";
  // external 选中时 active 必须显式置空：否则会回落到 items[0]，
  // 中间区被误渲染成群聊/私聊，外部用户消息流根本轮不到。
  const active = externalUserId
    ? null
    : (items.find((item) => item.id === selected) ?? items[0] ?? null);
  const isGroup = active?.type === "group";
  const teamId = isGroup ? (active?.id.replace("group:", "") ?? "") : "";
  const memberId = !isGroup ? (active?.id.replace("dm:", "") ?? "") : "";

  const teamQuery = useQuery({
    queryKey: ["team", teamId],
    queryFn: () => teamsApi.get(teamId),
    enabled: !!user?.id && isGroup && !!teamId,
    /**
     * 席级 sessionStatus（轮流状态点数据源）必须**实时**反映「正在执行」。
     *
     * 这是头像状态角标与黄色忙碌横幅的状态源：SSE session.updated / agent.status
     * 触发 1s 防抖失效，5s 轮询兜底；不能与 conversations/messages 一起拉长到 30s
     * （否则状态变化最长延迟 30s）。只对当前打开的群生效，开销可控。
     */
    refetchInterval: 5000,
  });
  /** 当前空间在线 Worker：无节点时给出明确提示（消息可发，但 Agent 不会执行）。 */
  const chatWorkersQuery = useQuery({
    queryKey: ["workers", "chat-no-worker"],
    queryFn: () => api.get<Array<{ id: string; status: string }>>("/workers"),
    enabled: isGroup && !!teamId,
    staleTime: 30_000,
  });
  const noOnlineWorker =
    isGroup &&
    chatWorkersQuery.isSuccess &&
    !(chatWorkersQuery.data ?? []).some((w) => w.status !== "offline");

  const memberQuery = useQuery({
    queryKey: ["member", memberId],
    queryFn: () => membersApi.get(memberId),
    enabled: !!user?.id && !isGroup && !!memberId,
  });

  const channelId = active?.channelId ?? null;
  const messagesQuery = useQuery({
    // 群聊按频道；私聊按成员跨群聚合（P4：一个成员一个 DM，历史消息不搬家）。
    queryKey: isGroup
      ? ["channel", channelId, "messages"]
      : ["member-messages", memberId],
    queryFn: () =>
      isGroup
        ? api.get<{ items: ChatMessage[] }>(`/channels/${channelId}/messages`, {
            query: { limit: 50 },
          })
        : api.get<{ items: ChatMessage[] }>(`/members/${memberId}/messages`, {
            query: { limit: 50 },
          }),
    enabled: !!user?.id && (isGroup ? !!channelId : !!memberId),
    refetchInterval: 30_000,
  });
  const messages = messagesQuery.data?.items ?? [];

  const teamTasksQuery = useQuery({
    queryKey: ["team-tasks", teamId, "chat-right"],
    queryFn: () =>
      api.get<{
        items: Array<{ id: string; title: string; status: string }>;
      }>("/tasks", { query: { teamId, page: 1, pageSize: 20 } }),
    enabled: !!user?.id && isGroup && !!teamId,
  });
  const teamTasks = teamTasksQuery.data?.items ?? [];

  // 成员目录：会话头像角色色、成员切换条忙碌态、右侧成员 Tab 共用。
  const directoryQuery = useQuery({
    queryKey: ["members", "directory"],
    queryFn: () => membersApi.list({ page: 1, pageSize: 100 }),
    enabled: !!user?.id,
    // 成员运行状态（黄点）与席级 sessionStatus 同为状态源：SSE 1s 防抖失效 + 5s 轮询兜底，
    // 必须保持响应；conversations / messages / external-users 仍维持 30s 轮询。
    refetchInterval: 5000,
  });
  const directory = useMemo<MemberDto[]>(
    () => directoryQuery.data?.items ?? [],
    [directoryQuery.data],
  );
  const memberById = useMemo(
    () => new Map(directory.map((m) => [m.id, m])),
    [directory],
  );
  const allTeamsQuery = useQuery({
    queryKey: ["teams", "chat-directory"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: !!user?.id,
  });
  const teamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of allTeamsQuery.data?.items ?? []) map.set(t.id, t.name);
    return map;
  }, [allTeamsQuery.data]);

  const rolesQuery = useQuery({
    queryKey: ["agent-roles", "chat"],
    queryFn: () => agentRolesApi.list({ page: 1, pageSize: 100 }),
    enabled: !!user?.id && isGroup,
  });
  const roleKeyById = useMemo(() => {
    const map = new Map<string, string>();
    for (const role of rolesQuery.data?.items ?? []) map.set(role.id, role.key);
    return map;
  }, [rolesQuery.data]);

  const pickerMembersQuery = useQuery({
    queryKey: ["members", "dm-picker"],
    queryFn: () =>
      membersApi.list({ page: 1, pageSize: 100, status: "active" }),
    enabled: !!user?.id && showDmPicker,
  });
  const pickerMembers = useMemo<MemberDto[]>(
    () => pickerMembersQuery.data?.items ?? [],
    [pickerMembersQuery.data],
  );
  const filteredPickerMembers = useMemo(() => {
    const kw = dmSearch.trim().toLowerCase();
    if (!kw) return pickerMembers;
    return pickerMembers.filter(
      (m) =>
        m.name.toLowerCase().includes(kw) ||
        (m.agent?.name ?? "").toLowerCase().includes(kw),
    );
  }, [pickerMembers, dmSearch]);

  const sendMutation = useMutation({
    mutationFn: (text: string) =>
      api.post(`/channels/${channelId}/messages`, { text }),
    onSuccess: () => {
      setInput("");
      setSendError(null);
      queryClient.invalidateQueries(
        isGroup
          ? { queryKey: ["channel", channelId, "messages"] }
          : { queryKey: ["member-messages", memberId] },
      );
      invalidateConversationsDebounced(queryClient);
    },
    onError: (err) => setSendError(errorText(err)),
  });

  const markReadMutation = useMutation({
    // 群聊：频道级已读；私聊：成员私聊一次全部已读（跨群聚合）。
    mutationFn: () =>
      isGroup
        ? api.patch(`/channels/${channelId}/read`)
        : api.patch(`/members/${memberId}/read`),
    onSuccess: () => {
      invalidateConversationsDebounced(queryClient);
    },
  });

  const startDmMutation = useMutation({
    mutationFn: (memberId: string) =>
      api.post<{ id: string; memberId?: string | null }>("/dm-channels", {
        memberId,
      }),
    onSuccess: (_channel, memberId) => {
      setShowDmPicker(false);
      setDmSearch("");
      invalidateConversationsDebounced(queryClient);
      router.replace(`/chat?c=${encodeURIComponent(`dm:${memberId}`)}`);
    },
    onError: (err) => setSendError(errorText(err)),
  });

  const dmTeamId = !isGroup
    ? (active?.contextTeamId ?? memberQuery.data?.groups?.[0]?.teamId ?? "")
    : "";
  const dmTeamQuery = useQuery({
    queryKey: ["team", dmTeamId],
    queryFn: () => teamsApi.get(dmTeamId),
    enabled: !!user?.id && !!dmTeamId,
  });
  const dmTeamName = dmTeamQuery.data?.name ?? null;
  const [dmNotice, setDmNotice] = useState<string | null>(null);
  const resetSessionMutation = useMutation({
    mutationFn: () => membersApi.resetSession(memberId),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["member", memberId] });
      queryClient.invalidateQueries({ queryKey: ["members"] });
      setDmNotice(
        result.reset > 0
          ? "已重置该成员的全局会话，下一轮将开新引擎会话（消息/记忆保留）"
          : "该成员尚未建立会话",
      );
    },
    onError: (err) => setDmNotice(errorText(err)),
  });
  /** 群聊成员视角右栏：重置该席位的团队会话（Post /teams/:id/members/:tmm_/reset-session）。 */
  const [seatResetFeedback, setSeatResetFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const resetSeatSessionMutation = useMutation({
    mutationFn: (seatId: string) =>
      api.post<{ teamId: string; memberId: string; session: unknown }>(
        `/teams/${teamId}/members/${seatId}/reset-session`,
        {},
      ),
    onSuccess: () => {
      setSeatResetFeedback({
        kind: "success",
        text: "已重置会话（消息/记忆保留）",
      });
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      invalidateConversationsDebounced(queryClient);
      queryClient.invalidateQueries({
        queryKey: ["team-member-session-info", teamId],
      });
    },
    onError: (err) => {
      setSeatResetFeedback({ kind: "error", text: errorText(err) });
    },
  });
  /** 群聊成员视角右栏：手动压缩该席位的当前会话上下文。 */
  const [seatCompactFeedback, setSeatCompactFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const compactSeatSessionMutation = useMutation({
    mutationFn: (seatId: string) =>
      api.post<{
        ok: boolean;
        status?: string;
        code?: string;
        message?: string;
        tokensBefore?: number | null;
        tokensAfter?: number | null;
      }>(`/teams/${teamId}/members/${seatId}/session-compact`, {}),
    onSuccess: (res) => {
      setSeatCompactFeedback({
        kind: res.ok ? "success" : "error",
        text:
          res.message ??
          (res.ok ? "会话上下文已压缩" : "会话压缩失败，请稍后重试"),
      });
      queryClient.invalidateQueries({
        queryKey: ["team-member-session-info", teamId],
      });
    },
    onError: (err) => {
      setSeatCompactFeedback({ kind: "error", text: errorText(err) });
    },
  });

  const createGroupMutation = useMutation({
    mutationFn: () => {
      const idx = groupMainMemberId
        ? groupMemberIds.indexOf(groupMainMemberId)
        : -1;
      if (idx < 0) throw new Error("请选择一个成员作为主 Agent");
      return teamsApi.create({
        name: groupName.trim(),
        members: groupMemberIds.map((id) => ({ memberId: id })),
        mainAgentMemberId: String(idx),
      });
    },
    onSuccess: (team) => {
      setShowNewGroup(false);
      setGroupName("");
      setGroupMemberIds([]);
      setGroupMainMemberId(null);
      setGroupError(null);
      invalidateConversationsDebounced(queryClient);
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      router.replace(`/chat?c=${encodeURIComponent(`group:${team.id}`)}`);
    },
    onError: (err) => setGroupError(errorText(err)),
  });

  // 打开会话时清零未读（channel 级已读；重复点开幂等）。
  useEffect(() => {
    if (!active || !channelId) return;
    if (active.unreadCount > 0) {
      markReadMutation.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id, active?.unreadCount, channelId]);

  // 切换会话时清空「成员过滤」，避免把上一个群的视角带到新会话。
  useEffect(() => {
    setFilterMemberId(null);
  }, [active?.id]);

  // 切换选中成员时清空上一次重置/压缩结果提示。
  useEffect(() => {
    setSeatResetFeedback(null);
    setSeatCompactFeedback(null);
  }, [filterMemberId]);

  const invalidateStatusCaches = () => {
    if (teamId) invalidateStatusDebounced(queryClient, ["team", teamId]);
    invalidateStatusDebounced(queryClient, ["members", "directory"]);
  };
  // SSE：新消息自动 upsert 到 ["channel", channelId, "messages"]（hook 内建），
  // 这里额外刷新左列表并滚动到底；座位/成员状态事件失效对应缓存。
  useRealtimeEvents({
    // team: 段放行 session.updated / agent.status（按 payload.teamId 或 taskId 匹配），
    // 驱动座位与成员状态缓存失效；channel: 段继续负责消息事件。
    scope: channelId
      ? isGroup && teamId
        ? `channel:${channelId},team:${teamId},global`
        : `channel:${channelId},global`
      : "global",
    enabled: !!user?.id && !!channelId,
    onSessionUpdated: invalidateStatusCaches,
    onAgentStatus: invalidateStatusCaches,
    onMessage: () => {
      invalidateConversationsDebounced(queryClient);
      if (active && active.unreadCount >= 0) {
        // 当前会话可见 → 新消息到达即视为已读，避免自己开着还累积未读
        markReadMutation.mutate();
      }
      if (!isGroup && memberId) {
        queryClient.invalidateQueries({
          queryKey: ["member-messages", memberId],
        });
      }
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
      }
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
  });

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, active?.id]);

  const roleBySender = useMemo(() => {
    const map = new Map<string, { name: string; role: RoleKey }>();
    for (const member of teamQuery.data?.members ?? []) {
      const role = toRoleKey(
        member.roleId ? (member.member?.defaultRoleId ?? null) : null,
      );
      if (member.member?.id) {
        map.set(member.member.id, { name: member.member.name, role });
      }
      map.set(member.id, {
        name: member.member?.name ?? member.alias,
        role,
      });
    }
    return map;
  }, [teamQuery.data]);

  const memberRole = toRoleKey(memberQuery.data?.role?.key ?? null);
  const team = teamQuery.data;

  /**
   * 群聊「成员视角」选中的席位：filterMemberId 是**席位 id**（tmm_）。
   * 选中后右栏改为该成员信息面板（见 GroupMemberContextPanel），
   * 并把 TeamSessionView 的内部团队/任务右栏让出来。
   */
  const selectedSeat: TeamMemberDto | null = useMemo(() => {
    if (!filterMemberId) return null;
    return (team?.members ?? []).find((m) => m.id === filterMemberId) ?? null;
  }, [filterMemberId, team]);
  /**
   * 团队席位的**唯一状态来源**：顶部头像点、黄色忙碌横幅、底部「会话运行中」
   * 全部消费这一份 seatPresenceById，避免轮询态与 SSE 态各说各话。
   */
  const seatPresenceById = useMemo(() => {
    const map: Record<string, MemberPresence> = {};
    for (const seat of team?.members ?? []) {
      const seatMemberSession =
        memberById.get(seat.memberId ?? "")?.session ?? null;
      map[seat.id] = resolveMemberPresence(
        seat.sessionStatus,
        seatMemberSession,
        seatMemberSession?.currentTeamId &&
          seatMemberSession.currentTeamId !== team?.id
          ? "正在其他群执行"
          : "正在执行",
      );
    }
    return map;
  }, [team?.members, team?.id, memberById]);
  /** 选中席位的状态（与成员切换条 chip 的角标同一判定来源，避免两处口径漂移）。 */
  const selectedSeatPresence: MemberPresence | null = useMemo(() => {
    if (!selectedSeat) return null;
    return seatPresenceById[selectedSeat.id] ?? null;
  }, [selectedSeat, seatPresenceById]);
  /** 选中席位的角色 key（复用 roleKeyById 的解析口径）。 */
  const selectedSeatRoleKey: RoleKey = selectedSeat
    ? toRoleKey(roleKeyById.get(selectedSeat.roleId ?? "") ?? null)
    : "developer";
  const member = memberQuery.data;

  const title = active?.title ?? "会话";
  const subtitle =
    active?.type === "group"
      ? `群聊 · ${team?.members.length ?? active?.memberCount ?? 0} 人`
      : member
        ? `${member.role?.name ?? "成员"} · ${member.status === "active" ? "启用中" : "已停用"}`
        : "成员私聊";

  const submit = () => {
    const text = input.trim();
    if (!text || !channelId) return;
    sendMutation.mutate(text);
  };

  const keyword = search.trim().toLowerCase();
  const filteredItems = items.filter((item) => {
    if (convFilter === "group" && item.type !== "group") return false;
    if (convFilter === "dm" && item.type !== "dm") return false;
    if (!keyword) return true;
    return (
      item.title.toLowerCase().includes(keyword) ||
      (item.lastMessage?.text ?? "").toLowerCase().includes(keyword)
    );
  });
  /** 外部用户搜索（契约 3.3.4）：客户端按姓名/渠道名/公司/岗位/联系方式过滤。 */
  const filteredExternalUsers = useMemo(() => {
    if (!keyword) return externalUsers;
    return externalUsers.filter((item) =>
      [item.name, item.displayName, item.company, item.position, item.contact]
        .filter((value): value is string => !!value)
        .some((value) => value.toLowerCase().includes(keyword)),
    );
  }, [externalUsers, keyword]);
  const pinnedItems = filteredItems.filter(
    (item) => item.type === "group" && item.pinned,
  );
  const restItems = filteredItems.filter(
    (item) => !(item.type === "group" && item.pinned),
  );
  const groupCount = items.filter((i) => i.type === "group").length;
  const dmCount = items.filter((i) => i.type === "dm").length;
  /** 正在执行的席位（与顶部头像点共享同一 seatPresenceById，老席位同样覆盖）。 */
  const busySeats = useMemo(
    () =>
      (team?.members ?? []).filter(
        (seat) => seatPresenceById[seat.id]?.running,
      ),
    [team?.members, seatPresenceById],
  );
  /** 本轮已结束、但后台 shell 仍在运行的席位（与头像蓝点/底部状态同源）。 */
  const backgroundSeats = useMemo(
    () =>
      (team?.members ?? []).filter(
        (seat) => seatPresenceById[seat.id]?.background,
      ),
    [team?.members, seatPresenceById],
  );
  /** 传给 TeamSessionView 底部状态行的同源运行席位（label 与顶部 chip 同口径）。 */
  const sharedRunningSeats = useMemo(
    () =>
      busySeats.map((seat) => ({
        teamMemberId: seat.id,
        agentId: seat.agentId,
        label: memberChipLabel(seat),
      })),
    [busySeats],
  );
  /** 传给 TeamSessionView 底部状态行的同源后台任务席位。 */
  const sharedBackgroundSeats = useMemo(
    () =>
      backgroundSeats.map((seat) => {
        const presence = seatPresenceById[seat.id];
        const tasks = presence?.backgroundTasks ?? [];
        return {
          teamMemberId: seat.id,
          agentId: seat.agentId,
          label: memberChipLabel(seat),
          count: tasks.length,
          command: tasks[0]?.command,
        };
      }),
    [backgroundSeats, seatPresenceById],
  );
  /** DM 已发消息但还没等到对方回复：给用户「进行中」反馈（超 2 分钟不再显示）。 */
  const lastDmMessage = active?.lastMessage ?? null;
  const dmWaiting =
    active?.type === "dm" &&
    (active.processing === true ||
      lastDmMessage?.status === "processing" ||
      // 私聊里系统消息（会话建立提示）也会插在用户消息之后；在 agent 回复出现前
      // 一律视为「等待/处理中」，避免状态条一闪就消失。
      (!!lastDmMessage &&
        lastDmMessage.senderType !== "agent" &&
        Date.now() - Date.parse(lastDmMessage.createdAt) < 120_000));
  const dmStreaming =
    active?.processing === true || lastDmMessage?.status === "processing";
  const busyTeamName = (memberId: string): string | null => {
    const currentTeamId =
      memberById.get(memberId)?.session?.currentTeamId ?? null;
    return currentTeamId ? (teamNameById.get(currentTeamId) ?? null) : null;
  };
  /**
   * 席位正在执行时的**归属描述**：区分「本群」与「其他群」。
   * 原先一律写「正在其他群处理消息」——本群自己在跑也这么说，读起来像跑错了地方。
   * 归属团队优先取席级状态（老席位 memberId 为 null 时成员库查不到 currentTeamId）。
   */
  const runningWhere = (seat: { memberId?: string | null }): string => {
    const otherTeam = busyTeamName(seat.memberId ?? "");
    if (otherTeam && otherTeam !== team?.name)
      return `正在「${otherTeam}」处理消息`;
    return "正在本群处理消息";
  };

  return (
    <main
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        position: "relative",
        backgroundColor: "var(--color-bg, #F8FAFC)",
      }}
    >
      {resetConfirm.dialog}
      {/* 左侧会话列表：桌面可拖拽调宽/可收起；移动端改为左侧抽屉（页面头部按钮打开） */}
      {isMobile && mobileConvOpen && (
        <div
          className="chat-mobile-backdrop"
          aria-hidden
          onClick={() => setMobileConvOpen(false)}
        />
      )}
      {(isMobile ? mobileConvOpen : !convPanel.collapsed) && (
          <aside
            data-testid="conversation-list-panel"
            className={isMobile ? "chat-mobile-conv-panel" : undefined}
            style={{
              width: isMobile ? "min(88vw, 340px)" : convPanel.width,
              ...(isMobile
                ? {
                    position: "absolute" as const,
                    top: 0,
                    bottom: 0,
                    left: 0,
                    zIndex: 71,
                    boxShadow: "12px 0 32px rgba(15,23,42,.18)",
                  }
                : {}),
              flexShrink: 0,
              borderRight: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            {isMobile && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexShrink: 0,
                  padding: "10px 12px",
                  borderBottom: `1px solid ${neutral[200]}`,
                }}
              >
                <span
                  style={{
                    fontSize: fontSize.md,
                    fontWeight: 700,
                    color: neutral[900],
                  }}
                >
                  会话列表
                </span>
                <button
                  type="button"
                  data-testid="chat-close-conversations"
                  onClick={() => setMobileConvOpen(false)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.xs,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  关闭 ✕
                </button>
              </div>
            )}
            <div
              style={{
                padding: `${space.lg}px ${space.lg}px ${space.sm}px`,
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <div
                  style={{
                    fontSize: fontSize.lg,
                    fontWeight: 700,
                    color: neutral[900],
                  }}
                >
                  会话
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    data-testid="new-group-chat"
                    title="新建群聊"
                    onClick={() => setShowNewGroup(true)}
                    style={{
                      border: `1px solid ${neutral[200]}`,
                      background: "var(--color-surface)",
                      color: "var(--color-accent-text)",
                      borderRadius: radius.sm,
                      padding: "2px 8px",
                      fontSize: fontSize.xs,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    ＋ 群聊
                  </button>
                  <button
                    type="button"
                    data-testid="new-dm-button"
                    title="发起新私聊"
                    onClick={() => setShowDmPicker(true)}
                    style={{
                      border: `1px solid ${neutral[200]}`,
                      background: "var(--color-surface)",
                      color: "var(--color-accent-text)",
                      borderRadius: radius.sm,
                      padding: "2px 8px",
                      fontSize: fontSize.xs,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    ＋ 私聊
                  </button>
                </div>
              </div>
              <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                {groupCount} 个群聊 · {dmCount} 个私聊
              </div>
              <input
                data-testid="conversation-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索群聊 / 成员 / 外部用户"
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: `6px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  fontSize: fontSize.sm,
                  fontFamily: fontFamily.body,
                  outline: "none",
                  backgroundColor: neutral[50],
                }}
              />
              <div
                style={{
                  display: "flex",
                  gap: 4,
                  padding: 3,
                  borderRadius: radius.md,
                  backgroundColor: neutral[100],
                  border: `1px solid ${neutral[200]}`,
                }}
              >
                {(
                  [
                    { key: "all", label: "全部", count: items.length },
                    { key: "group", label: "群聊", count: groupCount },
                    { key: "dm", label: "成员", count: dmCount },
                    {
                      key: "external",
                      label: "外部用户",
                      count: externalTotal,
                    },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    data-testid={`conversation-filter-${tab.key}`}
                    onClick={() => setConvFilter(tab.key)}
                    style={{
                      flex: 1,
                      padding: "4px 0",
                      border: "none",
                      borderRadius: radius.sm,
                      cursor: "pointer",
                      fontSize: fontSize.xs,
                      fontWeight: 600,
                      fontFamily: fontFamily.body,
                      backgroundColor:
                        convFilter === tab.key
                          ? "var(--color-surface)"
                          : "transparent",
                      color:
                        convFilter === tab.key
                          ? "var(--color-accent-text)"
                          : neutral[500],
                      boxShadow: convFilter === tab.key ? shadow.sm : undefined,
                    }}
                  >
                    {tab.label} {tab.count}
                  </button>
                ))}
              </div>
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: `0 8px ${space.md}px`,
              }}
            >
              {convFilter === "external" ? (
                externalUsersQuery.isPending ? (
                  <div
                    style={{
                      padding: space.lg,
                      color: neutral[500],
                      fontSize: fontSize.sm,
                    }}
                  >
                    加载中…
                  </div>
                ) : externalUsersQuery.isError && externalUsers.length === 0 ? (
                  <QueryErrorState
                    compact
                    testid="external-users-error"
                    message={readableErrorMessage(
                      externalUsersQuery.error,
                      "加载外部用户失败，请重试",
                    )}
                    onRetry={() => void externalUsersQuery.refetch()}
                  />
                ) : filteredExternalUsers.length === 0 ? (
                  <div
                    data-testid="external-user-empty"
                    style={{
                      padding: space.lg,
                      color: neutral[500],
                      fontSize: fontSize.sm,
                      lineHeight: 1.7,
                    }}
                  >
                    {externalUsers.length === 0
                      ? "暂无外部用户：外部渠道（企微等）用户发消息后会自动汇总到这里。"
                      : "没有匹配的外部用户"}
                  </div>
                ) : (
                  <ExternalUserList
                    items={filteredExternalUsers}
                    activeId={externalUserId || null}
                    onSelect={(id) => {
                      setSendError(null);
                      router.replace(
                        `/chat?c=${encodeURIComponent(`external:${id}`)}`,
                      );
                      if (isMobile) setMobileConvOpen(false);
                    }}
                  />
                )
              ) : conversationsQuery.isPending ? (
                <div
                  data-testid="conversations-loading"
                  aria-busy="true"
                  aria-label="会话列表加载中"
                  style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: `4px ${space.sm}px` }}
                >
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} style={{ display: "flex", alignItems: "center", gap: space.sm, padding: `${space.sm}px 4px` }}>
                      <Skeleton width={32} height={32} radius={10} />
                      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                        <Skeleton width="62%" height={12} />
                        <Skeleton width="40%" height={10} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : conversationsQuery.isError && items.length === 0 ? (
                <QueryErrorState
                  compact
                  testid="conversations-error"
                  message={readableErrorMessage(
                    conversationsQuery.error,
                    "加载会话列表失败，请重试",
                  )}
                  onRetry={() => void conversationsQuery.refetch()}
                />
              ) : filteredItems.length === 0 ? (
                items.length === 0 ? (
                  <div
                    data-testid="conversations-empty"
                    style={{
                      padding: space.lg,
                      color: neutral[500],
                      fontSize: fontSize.sm,
                      display: "flex",
                      flexDirection: "column",
                      gap: space.sm,
                      lineHeight: 1.7,
                    }}
                  >
                    <span>还没有会话：先创建或加入一个团队，或发起私聊。</span>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: space.xs }}>
                      <button
                        type="button"
                        onClick={() => setShowNewGroup(true)}
                        style={{
                          padding: "4px 10px",
                          borderRadius: radius.sm,
                          border: `1px solid ${neutral[200]}`,
                          backgroundColor: "var(--color-surface)",
                          color: "var(--color-accent-text)",
                          fontSize: fontSize.xs,
                          fontWeight: 600,
                          cursor: "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        ＋ 新建群聊
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowDmPicker(true)}
                        style={{
                          padding: "4px 10px",
                          borderRadius: radius.sm,
                          border: `1px solid ${neutral[200]}`,
                          backgroundColor: "var(--color-surface)",
                          color: "var(--color-accent-text)",
                          fontSize: fontSize.xs,
                          fontWeight: 600,
                          cursor: "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        ＋ 发起私聊
                      </button>
                      <Link
                        href="/teams"
                        style={{
                          padding: "4px 10px",
                          borderRadius: radius.sm,
                          border: `1px solid ${neutral[200]}`,
                          backgroundColor: "var(--color-surface)",
                          color: neutral[600],
                          fontSize: fontSize.xs,
                          fontWeight: 600,
                          textDecoration: "none",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        去团队与成员
                      </Link>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      padding: space.lg,
                      color: neutral[500],
                      fontSize: fontSize.sm,
                    }}
                  >
                    没有匹配的会话
                  </div>
                )
              ) : (
                <>
                  {pinnedItems.length > 0 && (
                    <>
                      <div
                        style={{
                          padding: `${space.sm}px ${space.sm}px 4px`,
                          fontSize: 12,
                          color: neutral[500],
                          fontWeight: 600,
                        }}
                      >
                        置顶
                      </div>
                      {pinnedItems.map((item) => (
                        <ConversationRow
                          key={item.id}
                          item={item}
                          active={active?.id === item.id}
                          roleKey={conversationRole(item, memberById)}
                          busy={
                            item.type === "dm" &&
                            (item.processing === true ||
                              memberById.get(item.id.replace("dm:", ""))
                                ?.session?.busyState === "running")
                          }
                          onClick={() => {
                            setSendError(null);
                            router.replace(
                              `/chat?c=${encodeURIComponent(item.id)}`,
                            );
                            if (isMobile) setMobileConvOpen(false);
                          }}
                        />
                      ))}
                    </>
                  )}
                  <div
                    style={{
                      padding: `${space.sm}px ${space.sm}px 4px`,
                      fontSize: 12,
                      color: neutral[500],
                      fontWeight: 600,
                    }}
                  >
                    {pinnedItems.length > 0 ? "全部会话" : "会话"}
                  </div>
                  {restItems.map((item) => (
                    <ConversationRow
                      key={item.id}
                      item={item}
                      active={active?.id === item.id}
                      roleKey={conversationRole(item, memberById)}
                      busy={
                        item.type === "dm" &&
                        (item.processing === true ||
                          memberById.get(item.id.replace("dm:", ""))?.session
                            ?.busyState === "running")
                      }
                      onClick={() => {
                        setSendError(null);
                        router.replace(
                          `/chat?c=${encodeURIComponent(item.id)}`,
                        );
                        if (isMobile) setMobileConvOpen(false);
                      }}
                    />
                  ))}
                </>
              )}
            </div>
          </aside>
      )}
      {!isMobile && (convPanel.collapsed ? (
        <PanelExpandRail
          side="left"
          label="展开会话列表"
          hint="会话列表"
          testId="conversation-list-rail"
          onExpand={convPanel.expand}
        />
      ) : (
        <PanelGutter
          side="left"
          testId="conversation-list-gutter"
          label="调整会话列表宽度"
          width={convPanel.width}
          onResizeStart={convPanel.onResizeStart}
          onNudge={convPanel.nudge}
          onCollapse={convPanel.collapse}
        />
      ))}

      {isGroup && teamId ? (
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex" }}>
          <TeamSessionView
            key={teamId}
            teamId={teamId}
            embedded
            hideRightPanel={rightPanelMode !== "full" || !!selectedSeat}
            filterMemberId={filterMemberId}
            externalUserNameById={externalUserNameById}
            organizeMode={organizing}
            onOrganizeModeChange={setOrganizing}
            sharedRunningSeats={sharedRunningSeats}
            sharedBackgroundSeats={sharedBackgroundSeats}
            onOpenConversationList={() => setMobileConvOpen(true)}
            onOpenSelectedMemberPanel={() => rightSidePanel.expand()}
            embeddedHeader={
              <>
                <header
                  className="chat-pane-header"
                  style={{
                    padding: compactHeight
                      ? `${space.sm}px ${space.md}px`
                      : `${space.md}px ${space.lg}px`,
                    borderBottom: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                  }}
                >
                  <GroupMemberSwitcher
                    team={team}
                    presenceBySeatId={seatPresenceById}
                    roleKeyById={roleKeyById}
                    filterMemberId={filterMemberId}
                    onFilterChange={(id) => {
                      setFilterMemberId(id);
                      if (isMobile) {
                        if (id) rightSidePanel.expand();
                        else rightSidePanel.collapse();
                      }
                    }}
                    compactHeight={compactHeight}
                  />
                  {compactHeight && busySeats.length > 0 && (
                    <span
                      data-testid="group-busy-banner"
                      title={busySeats
                        .map((s) => `${memberChipLabel(s)} ${runningWhere(s)}`)
                        .join("；")}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        flexShrink: 0,
                        padding: "1px 7px",
                        borderRadius: radius.pill,
                        backgroundColor: "#FFFBEB",
                        border: "1px solid #FDE68A",
                        fontSize: 12,
                        color: "#92400E",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <span style={{ color: "#F59E0B" }}>●</span>
                      {busySeats.length} 执行中
                    </span>
                  )}
                  {compactHeight && backgroundSeats.length > 0 && (
                    <span
                      data-testid="group-background-banner"
                      title={backgroundSeats
                        .map((s) => {
                          const p = seatPresenceById[s.id];
                          return `${memberChipLabel(s)} ${p?.label ?? "后台任务运行中"}`;
                        })
                        .join("；")}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        flexShrink: 0,
                        padding: "1px 7px",
                        borderRadius: radius.pill,
                        backgroundColor: "#EFF6FF",
                        border: "1px solid #BFDBFE",
                        fontSize: 12,
                        color: "#1D4ED8",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <span style={{ color: "#3B82F6" }}>●</span>
                      后台任务{" "}
                      {backgroundSeats.reduce(
                        (n, s) =>
                          n +
                          (seatPresenceById[s.id]?.backgroundTasks.length ?? 0),
                        0,
                      )}
                    </span>
                  )}
                </header>

                {!compactHeight && backgroundSeats.length > 0 && (
                  <div
                    data-testid="group-background-banner"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: `${space.xs + 2}px ${space.lg}px`,
                      backgroundColor: "#EFF6FF",
                      borderBottom: "1px solid #BFDBFE",
                      fontSize: fontSize.xs,
                      color: "#1D4ED8",
                      minWidth: 0,
                    }}
                  >
                    <span>◐</span>
                    <span
                      style={{
                        fontWeight: 600,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {backgroundSeats
                        .map((s) => {
                          const p = seatPresenceById[s.id];
                          const cmd = p?.backgroundTasks?.[0]?.command;
                          return `${memberChipLabel(s)} ${p?.label ?? "后台任务运行中"}${cmd ? `：${cmd}` : ""}`;
                        })
                        .join("；")}
                    </span>
                    <span style={{ color: "#2563EB", flexShrink: 0 }}>
                      本轮已结束，后台仍在执行
                    </span>
                  </div>
                )}

                {!compactHeight && busySeats.length > 0 && (
                  <div
                    data-testid="group-busy-banner"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: `${space.xs + 2}px ${space.lg}px`,
                      backgroundColor: "#FFFBEB",
                      borderBottom: "1px solid #FDE68A",
                      fontSize: fontSize.xs,
                      color: "#92400E",
                    }}
                  >
                    <span>⏳</span>
                    <span style={{ fontWeight: 600 }}>
                      {busySeats
                        .map((s) => `${memberChipLabel(s)} ${runningWhere(s)}`)
                        .join("；")}
                    </span>
                    <span style={{ color: "var(--color-warn-text)" }}>
                      消息照常送达，不拦截，成员自行安排先后
                    </span>
                  </div>
                )}
              </>
            }
          />

          {/*
            右栏优先级：选中成员 → 成员信息面板（成员视角）；否则按面板密度显示
            团队面板（compact）或由 TeamSessionView 内部渲染团队/任务 Tab（full）。
            两者都套在 PanelShell 里：可收起、可拖宽（小屏默认收起，见 useSidePanel）。
          */}
          {selectedSeat && selectedSeatPresence ? (
            <PanelShell
              side="right"
              controller={rightSidePanel}
              label="调整成员信息栏宽度"
              testId="group-member-context-shell"
              railHint="成员信息"
            >
              {(width) => (
                <GroupMemberContextPanel
                  width={width}
                  teamName={team?.name}
                  seat={selectedSeat}
                  presence={selectedSeatPresence}
                  isMainAgent={team?.mainAgentMemberId === selectedSeat.id}
                  roleKey={selectedSeatRoleKey}
                  onClose={() => {
                    setFilterMemberId(null);
                    if (isMobile) rightSidePanel.collapse();
                  }}
                  onResetSession={() => {
                    if (resetSeatSessionMutation.isPending) return;
                    const seat = selectedSeat;
                    void resetConfirm
                      .confirm({
                        testid: "confirm-reset-seat-session",
                        title: "重置会话",
                        description: `确认重置「${memberChipLabel(seat)}」的全局会话？消息与记忆保留。`,
                        confirmLabel: "重置",
                      })
                      .then((ok) => {
                        if (ok) resetSeatSessionMutation.mutate(seat.id);
                      });
                  }}
                  resetting={
                    resetSeatSessionMutation.isPending &&
                    resetSeatSessionMutation.variables === selectedSeat.id
                  }
                  resetFeedback={seatResetFeedback}
                  onCompactSession={() => {
                    if (compactSeatSessionMutation.isPending) return;
                    const seat = selectedSeat;
                    setSeatCompactFeedback(null);
                    compactSeatSessionMutation.mutate(seat.id);
                  }}
                  compacting={
                    compactSeatSessionMutation.isPending &&
                    compactSeatSessionMutation.variables === selectedSeat.id
                  }
                  compactFeedback={seatCompactFeedback}
                />
              )}
            </PanelShell>
          ) : (
            rightPanelMode === "compact" && (
              <PanelShell
                side="right"
                controller={rightSidePanel}
                label="调整群信息栏宽度"
                testId="group-context-shell"
                railHint="群信息"
              >
                {(width) => (
                  <GroupContextPanel
                    width={width}
                    team={team}
                    active={active}
                    tasks={teamTasks}
                    tasksLoading={teamTasksQuery.isPending}
                    roleKeyById={roleKeyById}
                    memberById={memberById}
                    filterMemberId={filterMemberId}
                    onFilterMember={(seatId: string | null) =>
                      setFilterMemberId(seatId)
                    }
                  />
                )}
              </PanelShell>
            )
          )}
        </div>
      ) : memberId && dmTeamId ? (
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex" }}>
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
            }}
          >
            <header
              className="chat-pane-header"
              style={{
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                display: "flex",
                alignItems: "center",
                gap: space.sm,
              }}
            >
              {isMobile && (
                <button
                  type="button"
                  data-testid="chat-open-conversations"
                  aria-label="打开会话列表"
                  onClick={() => setMobileConvOpen(true)}
                  style={mobileHeaderBtnStyle}
                >
                  ☰
                </button>
              )}
              <AgentAvatar role={memberRole} size="sm" />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span
                    style={{
                      fontSize: fontSize.md,
                      fontWeight: 700,
                      color: neutral[900],
                    }}
                  >
                    {member?.name ?? title}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      color:
                        member?.status === "active"
                          ? "var(--color-accent-text)"
                          : neutral[500],
                      backgroundColor:
                        member?.status === "active"
                          ? "var(--color-accent-soft)"
                          : neutral[100],
                      borderRadius: radius.pill,
                      padding: "1px 8px",
                    }}
                  >
                    {member?.status === "active" ? "启用中" : "已停用"}
                  </span>
                </div>
                <div className="chat-mobile-hide" style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  私聊 · 全局会话：
                  {member?.session
                    ? member.session.busyState === "running"
                      ? "处理中"
                      : "空闲"
                    : "未建立"}
                  {dmTeamName ? ` · 最近活跃群：${dmTeamName}` : ""}
                </div>
              </div>
              <span style={{ flex: 1 }} />
              {dmNotice && (
                <span
                  className="chat-mobile-hide"
                  style={{
                    fontSize: 12,
                    color: "var(--color-accent-text)",
                    maxWidth: 320,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {dmNotice}
                </span>
              )}
              {(member?.session?.busyState === "running" || dmWaiting) && (
                <span
                  data-testid="dm-processing"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: fontSize.xs,
                    color: "var(--color-warn-text)",
                    backgroundColor: "#FFFBEB",
                    border: "1px solid #FDE68A",
                    borderRadius: radius.pill,
                    padding: "2px 10px",
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      backgroundColor: "#F59E0B",
                      animation: "pulse 1.2s infinite",
                    }}
                  />
                  {member?.session?.busyState === "running" || dmStreaming
                    ? "处理中…"
                    : "已发送，等待回复…"}
                </span>
              )}
              <button
                type="button"
                className="chat-mobile-hide"
                disabled={resetSessionMutation.isPending}
                onClick={async () => {
                  if (
                    await resetConfirm.confirm({
                      testid: "confirm-reset-member-session",
                      title: "重置全局会话",
                      description:
                        "确认重置该成员的全局会话？消息与记忆不受影响。",
                      confirmLabel: "重置",
                    })
                  )
                    resetSessionMutation.mutate();
                }}
                style={{
                  border: `1px solid ${neutral[200]}`,
                  background: "var(--color-surface)",
                  color: neutral[600],
                  borderRadius: radius.md,
                  padding: "3px 10px",
                  fontSize: fontSize.xs,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                {resetSessionMutation.isPending ? "重置中…" : "重置会话"}
              </button>
              {isMobile && (
                <button
                  type="button"
                  data-testid="chat-open-info-panel"
                  onClick={() =>
                    rightSidePanel.collapsed
                      ? rightSidePanel.expand()
                      : rightSidePanel.collapse()
                  }
                  style={mobileInfoBtnStyle}
                >
                  资料
                </button>
              )}
            </header>
            <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
              <TeamSessionView
                teamId={dmTeamId}
                embedded
                hideRightPanel
                privateMemberId={memberId}
                hideInlineStatus
              />
            </div>
          </div>
          <PanelShell
            side="right"
            controller={rightSidePanel}
            label="调整成员信息栏宽度"
            testId="member-context-shell"
            railHint="成员信息"
          >
            {(width) => (
              <MemberContextPanel
                width={width}
                member={member}
                session={member?.session ?? null}
                teamName={dmTeamName}
                onReset={() => {
                  void resetConfirm
                    .confirm({
                      testid: "confirm-reset-member-session",
                      title: "重置全局会话",
                      description:
                        "确认重置该成员的全局会话？消息与记忆不受影响。",
                      confirmLabel: "重置",
                    })
                    .then((ok) => {
                      if (ok) resetSessionMutation.mutate();
                    });
                }}
                resetting={resetSessionMutation.isPending}
              />
            )}
          </PanelShell>
        </div>
      ) : externalUserId ? (
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex" }}>
          {/* 外部用户：中间只读消息回看，右侧资料维护（布局同私聊分支） */}
          <ExternalUserConversation
            userId={externalUserId}
            onOpenConversations={() => setMobileConvOpen(true)}
            onOpenProfile={() =>
              rightSidePanel.collapsed
                ? rightSidePanel.expand()
                : rightSidePanel.collapse()
            }
          />
          <PanelShell
            side="right"
            controller={rightSidePanel}
            label="调整外部用户资料栏宽度"
            testId="external-user-profile-shell"
            railHint="用户资料"
          >
            {(width) => (
              <ExternalUserProfilePanel userId={externalUserId} width={width} />
            )}
          </PanelShell>
        </div>
      ) : (
        <>
          {/* 中间消息区 */}
          <section
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            <header
              className="chat-pane-header"
              style={{
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
              }}
            >
              <div
                style={{ display: "flex", alignItems: "center", gap: space.sm }}
              >
                {isMobile && (
                  <button
                    type="button"
                    data-testid="chat-open-conversations"
                    aria-label="打开会话列表"
                    onClick={() => setMobileConvOpen(true)}
                    style={mobileHeaderBtnStyle}
                  >
                    ☰
                  </button>
                )}
                <AgentAvatar
                  role={isGroup ? "product" : memberRole}
                  size="sm"
                />
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: fontSize.md,
                      fontWeight: 700,
                      color: neutral[900],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {title}
                  </div>
                  <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                    {subtitle}
                  </div>
                </div>
                <span style={{ flex: 1 }} />
                {active?.pinned && (
                  <span
                    style={{
                      fontSize: 12,
                      color: "var(--color-warn-text)",
                      backgroundColor: "var(--color-warn-bg)",
                      borderRadius: radius.pill,
                      padding: "1px 8px",
                    }}
                  >
                    置顶
                  </span>
                )}
                {isMobile && (
                  <button
                    type="button"
                    data-testid="chat-open-info-panel"
                    onClick={() =>
                      rightSidePanel.collapsed
                        ? rightSidePanel.expand()
                        : rightSidePanel.collapse()
                    }
                    style={mobileInfoBtnStyle}
                  >
                    信息
                  </button>
                )}
              </div>
            </header>

            {isGroup && (team?.members.length ?? 0) > 0 && (
              <div
                style={{
                  display: "flex",
                  gap: 10,
                  padding: `${space.sm}px ${space.lg}px`,
                  borderBottom: `1px solid ${neutral[100]}`,
                  backgroundColor: "var(--color-surface)",
                  overflowX: "auto",
                }}
              >
                <MemberChip name="全部" role="product" active />
                {team?.members.map((seat) => (
                  <MemberChip
                    key={seat.id}
                    name={seat.member?.name ?? seat.alias}
                    role={toRoleKey(roleKeyById.get(seat.roleId ?? "") ?? null)}
                    active={false}
                  />
                ))}
              </div>
            )}

            <div
              ref={listRef}
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: `${space.lg}px ${space.xl}px`,
                display: "flex",
                flexDirection: "column",
                gap: space.md,
              }}
            >
              {messagesQuery.isPending ? (
                <div style={{ color: neutral[500], fontSize: fontSize.sm }}>
                  加载消息中…
                </div>
              ) : messagesQuery.isError && messages.length === 0 ? (
                <QueryErrorState
                  compact
                  testid="messages-error"
                  message={readableErrorMessage(
                    messagesQuery.error,
                    "加载消息失败，请重试",
                  )}
                  onRetry={() => void messagesQuery.refetch()}
                />
              ) : messages.length === 0 ? (
                <div
                  style={{
                    margin: "auto",
                    color: neutral[500],
                    fontSize: fontSize.sm,
                  }}
                >
                  {isGroup
                    ? "还没有消息，@ 一位成员开始协作"
                    : `和「${title}」的私聊还没有消息`}
                </div>
              ) : (
                messages.map((msg) => {
                  const text =
                    typeof msg.content === "string"
                      ? msg.content
                      : (msg.content?.text ?? "");
                  const parts =
                    typeof msg.content === "object" && msg.content?.parts
                      ? msg.content.parts
                      : [];
                  if (msg.senderType === "system") {
                    return (
                      <div
                        key={msg.id}
                        style={{
                          alignSelf: "center",
                          fontSize: fontSize.xs,
                          color: neutral[500],
                          backgroundColor: neutral[100],
                          borderRadius: radius.pill,
                          padding: "2px 10px",
                        }}
                      >
                        {text || "系统消息"}
                      </div>
                    );
                  }
                  if (msg.senderType === "agent") {
                    const sender = msg.senderInstanceId
                      ? roleBySender.get(msg.senderInstanceId)
                      : msg.senderId
                        ? roleBySender.get(msg.senderId)
                        : undefined;
                    const role =
                      sender?.role ?? (isGroup ? "developer" : memberRole);
                    return (
                      <MsgParts
                        key={msg.id}
                        parts={parts}
                        bodyText={text}
                        author={sender?.name ?? (isGroup ? "Agent" : title)}
                        role={role}
                        time={formatClockTime(msg.createdAt)}
                        messageStatus={msg.status}
                      />
                    );
                  }
                  return (
                    <ChatBubble
                      key={msg.id}
                      text={text}
                      type="user"
                      time={formatClockTime(msg.createdAt)}
                      status={msg.status}
                    />
                  );
                })
              )}
            </div>

            <footer
              style={{
                borderTop: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                padding: `${space.sm}px ${space.lg}px ${space.md}px`,
              }}
            >
              {noOnlineWorker && (
                <div
                  data-testid="chat-no-worker-hint"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                    marginBottom: 6,
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    backgroundColor: "var(--color-warn-bg)",
                    border: "1px solid rgba(245,158,11,0.28)",
                    color: "var(--color-warn-text)",
                    fontSize: fontSize.xs,
                  }}
                >
                  <span>
                    当前空间没有可用的 Worker 节点，消息可以发送，但 Agent
                    不会执行。
                  </span>
                  <Link
                    href="/workers"
                    style={{
                      color: "var(--color-warn-text)",
                      fontWeight: 600,
                      textDecoration: "underline",
                    }}
                  >
                    去 Worker 节点 →
                  </Link>
                </div>
              )}
              {sendError && (
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: "var(--color-danger-text)",
                    marginBottom: 6,
                  }}
                >
                  {sendError}
                </div>
              )}
              <div
                style={{
                  display: "flex",
                  gap: space.sm,
                  alignItems: "flex-end",
                }}
              >
                <textarea
                  data-testid="chat-input"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      submit();
                    }
                  }}
                  placeholder={
                    isGroup
                      ? "输入消息，@ 提及群内成员…"
                      : `发送私聊消息给 ${title}…`
                  }
                  rows={2}
                  style={{
                    flex: 1,
                    resize: "none",
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    fontSize: fontSize.sm,
                    fontFamily: fontFamily.body,
                    outline: "none",
                  }}
                />
                <button
                  type="button"
                  data-testid="chat-send"
                  disabled={!input.trim() || sendMutation.isPending}
                  onClick={submit}
                  style={{
                    padding: `${space.sm + 2}px ${space.lg}px`,
                    borderRadius: radius.md,
                    border: "none",
                    backgroundColor: input.trim()
                      ? "var(--color-brand-fill)"
                      : neutral[200],
                    color: "#FFF",
                    fontWeight: 600,
                    fontSize: fontSize.sm,
                    cursor: input.trim() ? "pointer" : "default",
                    fontFamily: fontFamily.body,
                  }}
                >
                  {sendMutation.isPending ? "发送中…" : "发送"}
                </button>
              </div>
            </footer>
          </section>

          {/* 右侧栏（无选中会话时的兜底成员概览）：同样可收起 + 可拖宽 */}
          <PanelShell
            side="right"
            controller={rightSidePanel}
            label="调整成员概览宽度"
            testId="member-side-shell"
            railHint="成员概览"
          >
            {(width) => (
              <aside
                style={{
                  width,
                  flexShrink: 0,
                  borderLeft: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  minHeight: 0,
                  overflow: "auto",
                  padding: space.lg,
                }}
              >
                <MemberSidePanel member={member} fallbackTitle={title} />
              </aside>
            )}
          </PanelShell>
        </>
      )}

      {showNewGroup && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            backgroundColor: "rgba(15,23,42,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
          }}
        >
          <div
            ref={newGroupModalRef}
            role="dialog"
            aria-modal="true"
            aria-label="新建群聊"
            style={{
              width: 520,
              maxWidth: "calc(100% - 48px)",
              maxHeight: "82%",
              display: "flex",
              flexDirection: "column",
              backgroundColor: "var(--color-surface)",
              borderRadius: radius.lg,
              boxShadow: shadow.lg,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[100]}`,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <div>
                <div
                  style={{
                    fontSize: fontSize.md,
                    fontWeight: 700,
                    color: neutral[900],
                  }}
                >
                  新建群聊
                </div>
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    marginTop: 2,
                  }}
                >
                  选择成员库里的成员，创建后即可开始群聊
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowNewGroup(false);
                  setGroupError(null);
                }}
                style={{
                  border: "none",
                  background: "none",
                  fontSize: fontSize.lg,
                  color: neutral[500],
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            </div>
            <div
              style={{
                padding: space.md,
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              <input
                data-testid="new-group-name"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder="群聊名称（例如：通知中心迭代）"
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: `8px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  fontSize: fontSize.sm,
                  fontFamily: fontFamily.body,
                  outline: "none",
                }}
              />
              <input
                value={dmSearch}
                onChange={(e) => setDmSearch(e.target.value)}
                placeholder="搜索成员"
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: `6px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  fontSize: fontSize.xs,
                  fontFamily: fontFamily.body,
                  outline: "none",
                  backgroundColor: neutral[50],
                }}
              />
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: `0 ${space.md}px ${space.md}px`,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              {(directoryQuery.isPending
                ? []
                : directory.filter(
                    (m) =>
                      !dmSearch.trim() ||
                      m.name
                        .toLowerCase()
                        .includes(dmSearch.trim().toLowerCase()),
                  )
              ).map((member) => {
                const checked = groupMemberIds.includes(member.id);
                return (
                  <label
                    key={member.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${checked ? "var(--color-accent-text)" : neutral[200]}`,
                      backgroundColor: checked
                        ? "color-mix(in srgb, var(--color-primary) 6%, transparent)"
                        : "var(--color-surface)",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setGroupError(null);
                        setGroupMemberIds((prev) =>
                          e.target.checked
                            ? [...prev, member.id]
                            : prev.filter((id) => id !== member.id),
                        );
                        if (!e.target.checked && groupMainMemberId === member.id) {
                          setGroupMainMemberId(null);
                        }
                      }}
                    />
                    <AgentAvatar
                      role={toRoleKey(member.role?.key ?? null)}
                      size="sm"
                    />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span
                        style={{
                          display: "block",
                          fontSize: fontSize.sm,
                          fontWeight: 600,
                          color: neutral[800],
                        }}
                      >
                        {member.name}
                      </span>
                      <span
                        style={{
                          display: "block",
                          fontSize: 12,
                          color: neutral[500],
                        }}
                      >
                        {member.role?.name ?? "成员"} · 已在 {member.groupCount}{" "}
                        个群
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            {groupMemberIds.length > 0 && (
              <div
                style={{
                  padding: `0 ${space.md}px ${space.md}px`,
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  fontSize: fontSize.xs,
                  color: neutral[600],
                }}
              >
                <span>主 Agent（必选）：</span>
                <select
                  data-testid="new-group-main-agent"
                  value={groupMainMemberId ?? ""}
                  onChange={(e) => {
                    setGroupMainMemberId(e.target.value || null);
                    setGroupError(null);
                  }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: `4px ${space.sm}px`,
                    borderRadius: radius.sm,
                    border: `1px solid ${neutral[200]}`,
                    fontSize: fontSize.xs,
                    fontFamily: fontFamily.body,
                    color: neutral[800],
                    backgroundColor: "var(--color-surface)",
                  }}
                >
                  <option value="">请选择主 Agent</option>
                  {groupMemberIds.map((id) => {
                    const m = directory.find((x) => x.id === id);
                    return (
                      <option key={id} value={id}>
                        {m?.name ?? id}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
            {groupError && (
              <div
                style={{
                  padding: `0 ${space.md}px`,
                  fontSize: fontSize.xs,
                  color: "var(--color-danger-text)",
                }}
              >
                {groupError}
              </div>
            )}
            <div
              style={{
                padding: space.md,
                borderTop: `1px solid ${neutral[100]}`,
                display: "flex",
                alignItems: "center",
                gap: space.sm,
              }}
            >
              <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                已选 {groupMemberIds.length} 位成员
              </span>
              <span style={{ flex: 1 }} />
              <button
                type="button"
                onClick={() => setShowNewGroup(false)}
                style={{
                  padding: `${space.sm}px ${space.lg}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.sm,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="create-group-submit"
                disabled={createGroupMutation.isPending}
                onClick={() => {
                  if (!groupName.trim()) {
                    setGroupError("请输入群聊名称");
                    return;
                  }
                  if (groupMemberIds.length === 0) {
                    setGroupError("至少选择一位成员");
                    return;
                  }
                  if (
                    !groupMainMemberId ||
                    !groupMemberIds.includes(groupMainMemberId)
                  ) {
                    setGroupError("请选择一个成员作为主 Agent");
                    return;
                  }
                  createGroupMutation.mutate();
                }}
                style={{
                  padding: `${space.sm}px ${space.lg}px`,
                  borderRadius: radius.md,
                  border: "none",
                  backgroundColor: "var(--color-brand-fill)",
                  color: "#FFF",
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  cursor: createGroupMutation.isPending ? "default" : "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                {createGroupMutation.isPending ? "创建中…" : "创建群聊"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDmPicker && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            backgroundColor: "rgba(15,23,42,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
          }}
        >
          <div
            ref={dmPickerModalRef}
            role="dialog"
            aria-modal="true"
            aria-label="发起私聊"
            style={{
              width: 480,
              maxWidth: "calc(100% - 48px)",
              maxHeight: "80%",
              display: "flex",
              flexDirection: "column",
              backgroundColor: "var(--color-surface)",
              borderRadius: radius.lg,
              boxShadow: shadow.lg,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[100]}`,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <div>
                <div
                  style={{
                    fontSize: fontSize.md,
                    fontWeight: 700,
                    color: neutral[900],
                  }}
                >
                  发起新私聊
                </div>
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    marginTop: 2,
                  }}
                >
                  从成员库选择一位成员；已有私聊会直接打开
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowDmPicker(false);
                  setDmSearch("");
                }}
                style={{
                  border: "none",
                  background: "none",
                  fontSize: fontSize.lg,
                  color: neutral[500],
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            </div>
            <div style={{ padding: space.md }}>
              <input
                data-testid="dm-picker-search"
                value={dmSearch}
                onChange={(e) => setDmSearch(e.target.value)}
                placeholder="搜索成员名 / Agent"
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: `${space.sm}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  fontSize: fontSize.sm,
                  fontFamily: fontFamily.body,
                  outline: "none",
                }}
              />
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: `0 ${space.md}px ${space.md}px`,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              {pickerMembersQuery.isPending ? (
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  加载中…
                </span>
              ) : filteredPickerMembers.length === 0 ? (
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  没有匹配的成员
                </span>
              ) : (
                filteredPickerMembers.map((member) => (
                  <button
                    key={member.id}
                    type="button"
                    data-testid="dm-picker-member"
                    disabled={startDmMutation.isPending}
                    onClick={() => startDmMutation.mutate(member.id)}
                    style={{
                      textAlign: "left",
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    <AgentAvatar
                      role={toRoleKey(member.role?.key ?? null)}
                      size="sm"
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: fontSize.sm,
                          fontWeight: 600,
                          color: neutral[800],
                        }}
                      >
                        {member.name}
                      </div>
                      <div style={{ fontSize: 12, color: neutral[500] }}>
                        {member.role?.name ?? "成员"} · 已在 {member.groupCount}{" "}
                        个群
                      </div>
                    </div>
                    <span
                      style={{
                        fontSize: 12,
                        color: "var(--color-accent-text)",
                      }}
                    >
                      发起私聊 →
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

/** useSearchParams 需要 Suspense 边界（Next App Router CSR bailout）。 */
/**
 * 成员切换条的名字显示。
 *
 * 线上 `member.name` 会带团队/群后缀（如「开发者-1（值班群：xxx）」），
 * 直接展示会被 `maxWidth` 截断成「开发者-1（值班群:…」，根本看不出是谁
 * （用户反馈「这个名称还是显示不全」）。
 * 规则：**优先 alias**（该成员在本团队的短名，语义最准），
 * 没有 alias 才回退 name 并去掉「（…）」后缀；完整名字仍放在 title 里供 hover。
 */
function memberChipLabel(seat: TeamMemberDto): string {
  const alias = (seat.alias ?? "").trim();
  if (alias) return alias;
  const name = (seat.member?.name ?? "").trim();
  if (!name) return "成员";
  return name.split(/（|\(/)[0].trim() || name;
}

/** 群头成员切换条：头像 + 名字，横向滚动。 */
function GroupMemberSwitcher({
  team,
  presenceBySeatId,
  roleKeyById,
  filterMemberId,
  onFilterChange,
  compactHeight,
}: {
  team: TeamDto | undefined;
  presenceBySeatId: Record<string, MemberPresence>;
  roleKeyById: Map<string, string | null>;
  filterMemberId: string | null;
  onFilterChange: (id: string | null) => void;
  compactHeight: boolean;
}) {
  return (
    <div
      data-testid="group-member-switcher"
      style={{
        display: "flex",
        alignItems: "center",
        gap: compactHeight ? 10 : 18,
        minWidth: 0,
        flex: 1,
        overflowX: "auto",
      }}
    >
      <button
        type="button"
        onClick={() => onFilterChange(null)}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 2,
          border: "none",
          background: "none",
          cursor: "pointer",
          padding: 0,
          fontFamily: fontFamily.body,
          flexShrink: 0,
        }}
      >
        <span
          style={{
            width: 28,
            height: 28,
            borderRadius: "50%",
            backgroundColor: !filterMemberId
              ? "var(--color-brand-fill)"
              : neutral[100],
            color: !filterMemberId ? "#FFF" : neutral[500],
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 12,
            fontWeight: 700,
          }}
        >
          全
        </span>
        <span
          style={{
            display: compactHeight ? "none" : undefined,
            fontSize: 12,
            color: !filterMemberId ? "var(--color-accent-text)" : neutral[500],
            fontWeight: !filterMemberId ? 700 : 400,
          }}
        >
          全部
        </span>
      </button>
      {(team?.members ?? []).map((seat) => {
        const roleKey = toRoleKey(roleKeyById.get(seat.roleId ?? "") ?? null);
        const presence =
          presenceBySeatId[seat.id] ??
          resolveMemberPresence(seat.sessionStatus, null, "正在执行");
        const selected = filterMemberId === seat.id;
        return (
          <button
            key={seat.id}
            type="button"
            data-testid="group-member-chip"
            data-presence={presence.tone}
            aria-label={`${seat.alias ?? seat.member?.name ?? "成员"} · ${presence.label}`}
            title={`${seat.alias ?? seat.member?.name ?? "成员"}${seat.member?.name && seat.alias ? `（${seat.member.name}）` : ""} · ${presence.label}`}
            onClick={() => onFilterChange(selected ? null : seat.id)}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 2,
              border: "none",
              background: "none",
              cursor: "pointer",
              padding: 0,
              fontFamily: fontFamily.body,
              flexShrink: 0,
            }}
          >
            <span style={{ position: "relative" }}>
              <AgentAvatar role={roleKey} size="sm" />
              {presence.tone !== "idle" && (
                <span
                  data-testid={`group-member-presence-${presence.tone}`}
                  aria-label={presence.label}
                  title={presence.label}
                  style={{
                    position: "absolute",
                    right: -1,
                    top: -1,
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    backgroundColor: PRESENCE_COLOR[presence.tone],
                    border: "1.5px solid #FFF",
                    boxShadow:
                      presence.tone === "running"
                        ? `0 0 0 2px ${PRESENCE_COLOR.running}44`
                        : presence.tone === "background"
                          ? `0 0 0 2px ${PRESENCE_COLOR.background}44`
                          : undefined,
                  }}
                />
              )}
            </span>
            <span
              style={{
                display: compactHeight ? "none" : undefined,
                fontSize: 12,
                color: selected ? "var(--color-accent-text)" : neutral[500],
                fontWeight: selected ? 700 : 400,
                maxWidth: 96,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {memberChipLabel(seat)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default function ChatPage() {
  return (
    <Suspense
      fallback={
        <main
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: neutral[500],
            fontSize: fontSize.sm,
          }}
        >
          加载会话…
        </main>
      }
    >
      <ChatPageContent />
    </Suspense>
  );
}

function conversationRole(
  item: ConversationItemDto,
  memberById: Map<string, MemberDto>,
): RoleKey {
  if (item.type === "group") return "product";
  const memberId = item.id.replace("dm:", "");
  return toRoleKey(memberById.get(memberId)?.role?.key ?? null);
}

/** 群头像配色（按群名哈希从固定色板取，稳定且区分度足够）。 */
function groupAvatarPalette(title: string): {
  backgroundImage: string;
  backgroundColor: string;
  color: string;
  border: string;
} {
  // 原型群头像为渐变圆角方块：按群名哈希取一组渐变，白字。
  const palettes = [
    { from: "#818CF8", to: "#4F46E5" },
    { from: "#2DD4BF", to: "var(--color-brand-fill)" },
    { from: "#60A5FA", to: "#2563EB" },
    { from: "#FBBF24", to: "#EA580C" },
    { from: "#A78BFA", to: "#7C3AED" },
  ];
  let hash = 0;
  for (let i = 0; i < title.length; i += 1)
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  const p = palettes[hash % palettes.length];
  return {
    backgroundImage: `linear-gradient(135deg, ${p.from}, ${p.to})`,
    backgroundColor: p.to,
    color: "#FFFFFF",
    border: "none",
  };
}

/** 会话列表预览：外部渠道正文剥掉 `[WeCom:...]` 传输前缀，避免改名后旧展示名残留在预览里。 */
function conversationPreviewText(item: ConversationItemDto): string {
  const text = stripInjectedContext(item.lastMessage?.text ?? "暂无消息");
  return item.lastMessage?.senderType === "external"
    ? stripExternalChannelPrefix(text)
    : text;
}

function ConversationRow({
  item,
  active,
  roleKey,
  busy = false,
  onClick,
}: {
  item: ConversationItemDto;
  active: boolean;
  roleKey: RoleKey;
  busy?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="conversation-item"
      data-conv-id={item.id}
      style={{
        width: "100%",
        textAlign: "left",
        border: "none",
        cursor: "pointer",
        display: "flex",
        gap: space.sm,
        alignItems: "center",
        padding: `${space.sm}px ${space.sm}px`,
        borderRadius: radius.md,
        backgroundColor: active ? "var(--color-accent-soft)" : "transparent",
        fontFamily: fontFamily.body,
      }}
    >
      <span
        style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}
      >
        {item.type === "group" ? (
          <AgentAvatar
            role="product"
            size="md"
            shape="square"
            dot={false}
            initials={item.title.slice(0, 1)}
            style={groupAvatarPalette(item.title)}
          />
        ) : (
          <AgentAvatar role={roleKey} size="md" />
        )}
        {busy && (
          <span
            data-testid="conversation-busy-tag"
            title="处理中"
            style={{
              position: "absolute",
              right: -10,
              top: -4,
              backgroundColor: "#F59E0B",
              color: "#FFF",
              borderRadius: radius.pill,
              padding: "0 5px",
              fontSize: 12,
              fontWeight: 700,
              lineHeight: "14px",
              whiteSpace: "nowrap",
              border: "1px solid var(--color-surface)",
              zIndex: 1,
            }}
          >
            处理中
          </span>
        )}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span
            style={{
              fontSize: fontSize.sm,
              fontWeight: 600,
              color: neutral[800],
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {item.title}
          </span>
          <span
            style={{
              flexShrink: 0,
              fontSize: 12,
              color:
                item.type === "group" ? "var(--color-accent-text)" : "#7C3AED",
              backgroundColor:
                item.type === "group"
                  ? "var(--color-accent-soft)"
                  : "rgba(124,58,237,0.10)",
              borderRadius: radius.pill,
              padding: "0 6px",
            }}
          >
            {item.badge}
          </span>
          {item.pinned && (
            <span style={{ fontSize: 12, color: "var(--color-warn-text)" }}>
              置顶
            </span>
          )}
          <span
            style={{ marginLeft: "auto", fontSize: 12, color: neutral[500] }}
          >
            {item.lastMessage
              ? formatClockTime(item.lastMessage.createdAt)
              : ""}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {conversationPreviewText(item)}
          </span>
          {item.unreadCount > 0 && (
            <span
              style={{
                marginLeft: "auto",
                minWidth: 18,
                height: 18,
                borderRadius: 9,
                backgroundColor: "var(--color-danger-text)",
                color: "#FFF",
                fontSize: 12,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "0 4px",
              }}
            >
              {item.unreadCount > 99 ? "99+" : item.unreadCount}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

function MemberChip({
  name,
  role,
  active,
}: {
  name: string;
  role: RoleKey;
  active: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 2,
        minWidth: 44,
      }}
    >
      <AgentAvatar role={role} size="sm" />
      <span
        style={{
          fontSize: 12,
          color: active ? "var(--color-accent-text)" : neutral[500],
          fontWeight: active ? 700 : 400,
          maxWidth: 52,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {name}
      </span>
    </div>
  );
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    pending: "待开始",
    queued: "排队中",
    in_progress: "进行中",
    blocked: "阻塞",
    pending_review: "待验收",
    completed: "已完成",
    archived: "已归档",
  };
  return map[status] ?? status;
}

function statusColor(status: string): string {
  if (status === "in_progress") return "var(--color-accent-text)";
  if (status === "blocked") return "var(--color-danger-text)";
  if (status === "pending_review") return "var(--color-warn-text)";
  if (status === "completed") return neutral[500];
  return neutral[500];
}

function GroupContextPanel({
  team,
  active,
  tasks,
  tasksLoading,
  roleKeyById,
  memberById,
  filterMemberId,
  onFilterMember,
  width = 300,
}: {
  team?: TeamDto;
  active: ConversationItemDto | null;
  tasks: Array<{ id: string; title: string; status: string }>;
  tasksLoading: boolean;
  roleKeyById: Map<string, string>;
  memberById: Map<string, MemberDto>;
  filterMemberId: string | null;
  onFilterMember: (seatId: string | null) => void;
  /** 面板宽度（由外层 PanelShell 的可拖拽宽度驱动）。 */
  width?: number;
}) {
  const [tab, setTab] = useState<"tasks" | "members" | "outputs">("tasks");
  const activeTask = tasks.find(
    (t) => t.status === "in_progress" || t.status === "pending_review",
  );
  const outputsQuery = useQuery({
    queryKey: ["chat-group-artifacts", team?.id, activeTask?.id],
    queryFn: () =>
      api.get<{ items: Array<{ id: string; title: string; type: string }> }>(
        `/tasks/${activeTask?.id}/artifacts`,
      ),
    enabled: tab === "outputs" && !!activeTask?.id,
  });
  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: "tasks", label: "任务" },
    { key: "members", label: "成员" },
    { key: "outputs", label: "产出" },
  ];
  return (
    <aside
      data-testid="group-context-panel"
      style={{
        width,
        flexShrink: 0,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        backgroundColor: "var(--color-surface)",
        borderLeft: `1px solid ${neutral[200]}`,
      }}
    >
      <div
        style={{
          display: "flex",
          borderBottom: `1px solid ${neutral[100]}`,
          flexShrink: 0,
        }}
      >
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            data-testid={`group-context-tab-${t.key}`}
            onClick={() => setTab(t.key)}
            style={{
              flex: 1,
              padding: `${space.md}px 0`,
              border: "none",
              borderBottom:
                tab === t.key
                  ? "2px solid var(--color-brand-fill)"
                  : "2px solid transparent",
              background: "none",
              cursor: "pointer",
              fontSize: fontSize.sm,
              fontWeight: tab === t.key ? 700 : 500,
              color: tab === t.key ? "var(--color-accent-text)" : neutral[500],
              fontFamily: fontFamily.body,
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: space.lg,
          display: "flex",
          flexDirection: "column",
          gap: space.md,
        }}
      >
        {tab === "tasks" && (
          <>
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              关联任务
            </div>
            {tasksLoading ? (
              <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                加载中…
              </span>
            ) : tasks.length === 0 ? (
              <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                暂无任务
              </span>
            ) : (
              tasks.slice(0, 6).map((task) => (
                <div
                  key={task.id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                  }}
                >
                  <span
                    style={{
                      fontSize: fontSize.sm,
                      fontWeight: 600,
                      color: neutral[800],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {task.title}
                  </span>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 12,
                      color: statusColor(task.status),
                    }}
                  >
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        backgroundColor: statusColor(task.status),
                      }}
                    />
                    {statusLabel(task.status)}
                  </span>
                </div>
              ))
            )}
          </>
        )}

        {tab === "members" && (
          <>
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              参与成员 · {team?.members.length ?? 0}
            </div>
            {(team?.members ?? []).map((seat) => {
              const member = memberById.get(seat.memberId ?? "");
              const busy = member?.session?.busyState === "running";
              const selected = filterMemberId === seat.id;
              return (
                <button
                  key={seat.id}
                  type="button"
                  onClick={() => onFilterMember(selected ? null : seat.id)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    border: `1px solid ${selected ? "var(--color-accent-text)" : neutral[200]}`,
                    backgroundColor: selected
                      ? "color-mix(in srgb, var(--color-primary) 6%, transparent)"
                      : "var(--color-surface)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontFamily: fontFamily.body,
                  }}
                >
                  <AgentAvatar
                    role={toRoleKey(roleKeyById.get(seat.roleId ?? "") ?? null)}
                    size="sm"
                  />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span
                      style={{
                        display: "block",
                        fontSize: fontSize.sm,
                        fontWeight: 600,
                        color: neutral[800],
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {member?.name ?? seat.member?.name ?? seat.alias}
                    </span>
                    <span
                      style={{
                        display: "block",
                        fontSize: 12,
                        color: busy ? "var(--color-warn-text)" : neutral[500],
                      }}
                    >
                      {member?.role?.name ?? "成员"} ·{" "}
                      {busy ? "其他群处理中" : "在线/空闲"}
                    </span>
                  </span>
                </button>
              );
            })}
          </>
        )}

        {tab === "outputs" && (
          <>
            <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              产出物{activeTask ? ` · ${activeTask.title}` : ""}
            </div>
            {!activeTask ? (
              <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                暂无进行中任务
              </div>
            ) : outputsQuery.isPending ? (
              <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                加载中…
              </div>
            ) : (outputsQuery.data?.items ?? []).length === 0 ? (
              <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                该任务暂无产出物
              </div>
            ) : (
              (outputsQuery.data?.items ?? []).slice(0, 8).map((item) => (
                <a
                  key={item.id}
                  href={`/docs/${activeTask.id}`}
                  style={{
                    textDecoration: "none",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                  }}
                >
                  <span
                    style={{
                      fontSize: fontSize.xs,
                      fontWeight: 600,
                      color: neutral[800],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {item.title}
                  </span>
                  <span style={{ fontSize: 12, color: neutral[500] }}>
                    {item.type}
                  </span>
                </a>
              ))
            )}
            <a
              href={`/docs?teamId=${team?.id ?? active?.contextTeamId ?? ""}`}
              style={{
                textAlign: "center",
                padding: "6px 0",
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                color: "var(--color-accent-text)",
                fontSize: fontSize.xs,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              打开团队文档站 →
            </a>
          </>
        )}
      </div>

      <div
        style={{
          flexShrink: 0,
          margin: space.md,
          padding: space.md,
          borderRadius: radius.md,
          border: `1px dashed ${neutral[300]}`,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div
          style={{
            fontSize: fontSize.xs,
            fontWeight: 700,
            color: neutral[700],
          }}
        >
          查看 Agent 会话
        </div>
        <div style={{ fontSize: 12, color: neutral[500], lineHeight: 1.6 }}>
          Agent 内部推理过程不广播到群聊，仅最终回复展示。
        </div>
        <a
          href={`/chat?c=${encodeURIComponent(`dm:${(team?.members ?? [])[0]?.memberId ?? ""}`)}`}
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-accent-text)",
            textDecoration: "none",
            fontWeight: 600,
          }}
        >
          打开成员会话 →
        </a>
      </div>
    </aside>
  );
}

type PanelIconName =
  | "chat"
  | "server"
  | "cpu"
  | "gauge"
  | "percent"
  | "layers"
  | "message"
  | "user"
  | "bot"
  | "database"
  | "arrowDown"
  | "arrowUp"
  | "sparkles"
  | "save"
  | "dollar"
  | "calendar"
  | "clock"
  | "refresh"
  | "folder"
  | "id"
  | "activity"
  | "compress";

/** 成员信息面板的轻量线性图标（不引入额外依赖，跟随 currentColor）。 */
function PanelIcon({
  name,
  size = 14,
}: {
  name: PanelIconName;
  size?: number;
}) {
  const paths: Record<PanelIconName, ReactNode> = {
    chat: (
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    ),
    server: (
      <>
        <rect x="3" y="4" width="18" height="6" rx="2" />
        <rect x="3" y="14" width="18" height="6" rx="2" />
        <path d="M7 7h.01M7 17h.01" />
      </>
    ),
    cpu: (
      <>
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
      </>
    ),
    gauge: (
      <>
        <path d="M12 14l4-4" />
        <path d="M3.34 19a10 10 0 1 1 17.32 0" />
      </>
    ),
    percent: (
      <>
        <path d="M19 5 5 19" />
        <circle cx="6.5" cy="6.5" r="2.5" />
        <circle cx="17.5" cy="17.5" r="2.5" />
      </>
    ),
    layers: (
      <>
        <polygon points="12 2 2 7 12 12 22 7 12 2" />
        <polyline points="2 17 12 22 22 17" />
        <polyline points="2 12 12 17 22 12" />
      </>
    ),
    message: (
      <>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        <path d="M8 9h8M8 13h5" />
      </>
    ),
    user: (
      <>
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </>
    ),
    bot: (
      <>
        <rect x="4" y="8" width="16" height="12" rx="2" />
        <path d="M12 4v4M8 2h8" />
        <circle cx="9" cy="14" r="1" />
        <circle cx="15" cy="14" r="1" />
      </>
    ),
    database: (
      <>
        <ellipse cx="12" cy="5" rx="9" ry="3" />
        <path d="M3 5v6c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
        <path d="M3 11v6c0 1.66 4.03 3 9 3s9-1.34 9-3v-6" />
      </>
    ),
    arrowDown: <path d="M12 5v14M19 12l-7 7-7-7" />,
    arrowUp: <path d="M12 19V5M5 12l7-7 7 7" />,
    sparkles: (
      <>
        <path d="m12 3-1.9 5.1L5 10l5.1 1.9L12 17l1.9-5.1L19 10l-5.1-1.9z" />
        <path d="M5 3v4M3 5h4M19 17v4M17 19h4" />
      </>
    ),
    save: (
      <>
        <path d="M19 21H5a2 2 0 0 1-2-2v-5l3-7h12l3 7v5a2 2 0 0 1-2 2z" />
        <circle cx="12" cy="15" r="2" />
      </>
    ),
    dollar: (
      <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    ),
    calendar: (
      <>
        <rect x="3" y="4" width="18" height="18" rx="2" />
        <path d="M16 2v4M8 2v4M3 10h18" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    refresh: (
      <>
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <path d="M21 3v6h-6" />
      </>
    ),
    folder: (
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    ),
    id: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <circle cx="8" cy="11" r="2" />
        <path d="M5.5 16c.5-1.4 1.5-2 2.5-2s2 .6 2.5 2M13 10h5M13 14h4" />
      </>
    ),
    activity: <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
    compress: (
      <>
        <path d="M8 3v3a2 2 0 0 1-2 2H3" />
        <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
        <path d="M3 16h3a2 2 0 0 1 2 2v3" />
        <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {paths[name]}
    </svg>
  );
}

/**
 * 群聊「成员视角」右栏：选中某成员后显示**成员信息**（而非团队面板）。
 * =============================================
 * 产品语义（2026-11-10 用户反馈）：点上方成员头像 = 进入该成员视角，
 * 右侧应回答「这个人是谁、在干什么」，而不是继续展示团队/任务信息。
 *
 * 为什么以**席位**（tmm_）为主键而不能只按成员库 id：成员库解耦前建的席位
 * `memberId` 为 null（seed 数据即如此），按 memberId 查会整块空白；
 * 因此这里以 seat 为真源，member/agent 仅作展示补充。
 */
function GroupMemberContextPanel({
  seat,
  teamName,
  presence,
  isMainAgent,
  roleKey,
  onClose,
  onResetSession,
  resetting = false,
  resetFeedback,
  onCompactSession,
  compacting = false,
  compactFeedback,
  width = 300,
}: {
  seat: TeamMemberDto;
  teamName?: string | null;
  presence: MemberPresence;
  isMainAgent: boolean;
  roleKey: RoleKey;
  onClose: () => void;
  /** 重置该成员团队会话（消息/记忆保留）。 */
  onResetSession?: () => void;
  /** 重置请求进行中。 */
  resetting?: boolean;
  /** 最近一次重置请求的结果提示。 */
  resetFeedback?: { kind: "success" | "error"; text: string } | null;
  /** 手动压缩该成员当前会话上下文。 */
  onCompactSession?: () => void;
  /** 压缩请求进行中。 */
  compacting?: boolean;
  /** 最近一次压缩请求的结果提示。 */
  compactFeedback?: { kind: "success" | "error"; text: string } | null;
  /** 面板宽度（由外层 PanelShell 的可拖拽宽度驱动）。 */
  width?: number;
}) {
  const name = seat.member?.name ?? seat.alias ?? "成员";
  const roleLabel = roles[roleKey]?.label ?? "成员";
  const agentName = seat.agent?.name ?? seat.agentId ?? "—";
  const lastActive = seat.sessionStatus?.lastActivityAt ?? null;
  /** 当前模型会话统计（模型/上下文/词元/成本/消息数）。 */
  const sessionInfoQuery = useQuery({
    queryKey: ["team-member-session-info", seat.teamId, seat.id],
    queryFn: () => teamsApi.getMemberSessionInfo(seat.teamId, seat.id),
    enabled: !!seat.teamId && !!seat.id,
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
  const sessionInfo = sessionInfoQuery.data;
  const tokens = sessionInfo?.tokens ?? {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
  const formatNumber = (value: number | null | undefined): string =>
    typeof value === "number" && Number.isFinite(value)
      ? value.toLocaleString("en-US")
      : "—";
  const formatSessionTime = (value: number | null | undefined): string => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return "—";
    }
    const d = new Date(value);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  /** 模型会话指标卡：图标 + 标签 + 加重数值，建立清晰层级。 */
  const metricCard = (
    key: string,
    label: string,
    value: string | number,
    icon: PanelIconName,
    options?: { span?: boolean; accent?: string },
  ) => (
    <div
      key={key}
      data-testid={`group-member-context-session-${key}`}
      style={{
        gridColumn: options?.span ? "1 / -1" : undefined,
        minWidth: 0,
        padding: "6px 8px",
        borderRadius: radius.sm,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[100]}`,
        display: "flex",
        flexDirection: "column",
        gap: 2,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          color: neutral[500],
          lineHeight: 1.3,
          minWidth: 0,
        }}
      >
        <span
          style={{
            display: "inline-flex",
            color: options?.accent ?? neutral[500],
          }}
        >
          <PanelIcon name={icon} size={11} />
        </span>
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </span>
      </div>
      <div
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: neutral[700],
          lineHeight: 1.4,
          wordBreak: "break-all",
        }}
      >
        {value}
      </div>
    </div>
  );
  /** 基础信息卡：与模型会话指标卡同款白底卡片 + 图标标签 + 加重数值。 */
  const infoCard = (
    label: string,
    value: string,
    testid?: string,
    icon?: PanelIconName,
  ) => (
    <div
      style={{
        minWidth: 0,
        padding: "6px 9px",
        borderRadius: radius.sm,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[100]}`,
        display: "flex",
        flexDirection: "column",
        gap: 2,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          color: neutral[500],
          lineHeight: 1.3,
          minWidth: 0,
        }}
      >
        {icon ? (
          <span style={{ display: "inline-flex", color: neutral[500] }}>
            <PanelIcon name={icon} size={11} />
          </span>
        ) : null}
        <span>{label}</span>
      </div>
      <div
        data-testid={testid}
        style={{
          fontSize: 12,
          fontWeight: 500,
          color: neutral[700],
          lineHeight: 1.45,
          wordBreak: "break-all",
        }}
      >
        {value}
      </div>
    </div>
  );

  return (
    <aside
      data-testid="group-member-context-panel"
      style={{
        width,
        flexShrink: 0,
        minHeight: 0,
        overflow: "auto",
        backgroundColor: "var(--color-surface)",
        borderLeft: `1px solid ${neutral[200]}`,
        padding: space.lg,
        display: "flex",
        flexDirection: "column",
        gap: space.md,
      }}
    >
      {/* 头部：头像 + 名字 + 角色 + 退出成员视角 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: space.md,
          borderRadius: radius.lg,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[200]}`,
        }}
      >
        <AgentAvatar role={roleKey} size="md" />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            data-testid="group-member-context-name"
            style={{
              fontSize: fontSize.md,
              fontWeight: 700,
              color: neutral[900],
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {name}
          </div>
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            {roleLabel}
            {isMainAgent ? " · 主 Agent" : ""}
          </div>
        </div>
        <button
          type="button"
          data-testid="group-member-context-close"
          onClick={onClose}
          title="退出成员视角，回到团队面板"
          style={{
            border: `1px solid ${neutral[200]}`,
            background: "var(--color-surface)",
            color: neutral[500],
            borderRadius: radius.md,
            padding: "3px 8px",
            fontSize: fontSize.xs,
            cursor: "pointer",
            fontFamily: fontFamily.body,
            flexShrink: 0,
          }}
        >
          返回团队
        </button>
      </div>

      {/* 当前工作状态：与头像状态角标同一判定来源 */}
      <div
        data-testid="group-member-context-status"
        data-presence={presence.tone}
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: `${space.sm}px ${space.md}px`,
          borderRadius: radius.md,
          backgroundColor:
            presence.tone === "idle"
              ? neutral[50]
              : `${PRESENCE_COLOR[presence.tone]}14`,
          border: `1px solid ${presence.tone === "idle" ? neutral[200] : `${PRESENCE_COLOR[presence.tone]}44`}`,
        }}
      >
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            flexShrink: 0,
            backgroundColor:
              presence.tone === "idle"
                ? neutral[300]
                : PRESENCE_COLOR[presence.tone],
          }}
        />
        <span
          style={{
            fontSize: fontSize.xs,
            color: neutral[700],
            fontWeight: 600,
          }}
        >
          {presence.label}
        </span>
        {lastActive && (
          <span
            style={{
              marginLeft: "auto",
              fontSize: 12,
              color: neutral[500],
              flexShrink: 0,
            }}
          >
            {formatClockTime(lastActive)}
          </span>
        )}
      </div>

      {(onCompactSession || onResetSession) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gap: 8,
            }}
          >
            {onCompactSession && (
              <button
                type="button"
                data-testid="group-member-context-compact-session"
                onClick={onCompactSession}
                disabled={compacting}
                title="手动压缩该成员的会话上下文"
                aria-label="压缩会话"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  width: "100%",
                  minWidth: 0,
                  padding: `${space.sm}px ${space.sm}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[700],
                  fontSize: fontSize.xs,
                  fontFamily: fontFamily.body,
                  cursor: compacting ? "not-allowed" : "pointer",
                  opacity: compacting ? 0.6 : 1,
                  whiteSpace: "nowrap",
                }}
              >
                <PanelIcon name="compress" size={13} />
                {compacting ? "压缩中…" : "压缩会话"}
              </button>
            )}
            {onResetSession && (
              <button
                type="button"
                data-testid="group-member-context-reset-session"
                onClick={onResetSession}
                disabled={resetting}
                title="重置该成员的全局会话（消息/记忆保留）"
                aria-label="重置会话"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  width: "100%",
                  minWidth: 0,
                  padding: `${space.sm}px ${space.sm}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[700],
                  fontSize: fontSize.xs,
                  fontFamily: fontFamily.body,
                  cursor: resetting ? "not-allowed" : "pointer",
                  opacity: resetting ? 0.6 : 1,
                  whiteSpace: "nowrap",
                }}
              >
                <PanelIcon name="refresh" size={13} />
                {resetting ? "重置中…" : "重置会话"}
              </button>
            )}
          </div>
          {compactFeedback && (
            <div
              data-testid="group-member-context-compact-feedback"
              role={compactFeedback.kind === "error" ? "alert" : "status"}
              style={{
                fontSize: 12,
                lineHeight: 1.5,
                color:
                  compactFeedback.kind === "error"
                    ? "var(--color-danger-text)"
                    : "#059669",
              }}
            >
              {compactFeedback.text}
            </div>
          )}
          {resetFeedback && (
            <div
              data-testid="group-member-context-reset-feedback"
              role={resetFeedback.kind === "error" ? "alert" : "status"}
              style={{
                fontSize: 12,
                lineHeight: 1.5,
                color:
                  resetFeedback.kind === "error"
                    ? "var(--color-danger-text)"
                    : "#059669",
              }}
            >
              {resetFeedback.text}
            </div>
          )}
        </div>
      )}

      {presence.backgroundTasks.length > 0 && (
        <div
          data-testid="group-member-context-background-tasks"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: "#EFF6FF",
            border: "1px solid #BFDBFE",
            fontSize: fontSize.xs,
            color: "#1D4ED8",
            minWidth: 0,
          }}
        >
          {presence.backgroundTasks.map((task) => (
            <div key={task.id} style={{ minWidth: 0 }}>
              <div
                style={{
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <PanelIcon name="layers" size={12} />
                后台任务 · {task.id}
              </div>
              {task.command ? (
                <div
                  style={{
                    fontFamily: "monospace",
                    fontSize: 11,
                    color: "#1E40AF",
                    wordBreak: "break-all",
                  }}
                >
                  {task.command}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {/* 当前模型会话统计（参考 opencode 上下文面板）：卡片分组 + 图标 + 主次层级 */}
      <div
        data-testid="group-member-context-session-info"
        style={{
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.md,
          display: "flex",
          flexDirection: "column",
          gap: space.sm,
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ display: "inline-flex", color: neutral[500] }}>
            <PanelIcon name="cpu" size={14} />
          </span>
          <span
            style={{
              fontSize: fontSize.xs,
              fontWeight: 700,
              color: neutral[700],
            }}
          >
            模型会话
          </span>
          {sessionInfoQuery.isFetching && (
            <span style={{ fontSize: 11, color: neutral[500] }}>刷新中…</span>
          )}
        </div>
        {!sessionInfo?.available ? (
          <div
            data-testid="group-member-context-session-info-empty"
            title={sessionInfo?.reason}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: `${space.md}px ${space.md}px`,
              borderRadius: radius.md,
              backgroundColor: neutral[50],
              border: `1px dashed ${neutral[200]}`,
              fontSize: 12,
              color: neutral[500],
              lineHeight: 1.6,
            }}
          >
            <PanelIcon name="database" size={14} />
            {sessionInfoQuery.isPending ? "加载中…" : "暂无会话信息"}
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: space.sm,
              borderRadius: radius.lg,
              backgroundColor: neutral[50],
              border: `1px solid ${neutral[100]}`,
              minWidth: 0,
            }}
          >
            {/* 会话标题（强调行） */}
            <div
              data-testid="group-member-context-session-title"
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "7px 9px",
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                minWidth: 0,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  color: "var(--color-accent-text)",
                  marginTop: 1,
                }}
              >
                <PanelIcon name="chat" size={14} />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontSize: 10.5,
                    color: neutral[500],
                    lineHeight: 1.3,
                  }}
                >
                  会话
                </div>
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: neutral[900],
                    lineHeight: 1.45,
                    wordBreak: "break-all",
                  }}
                >
                  {sessionInfo.title ||
                    (teamName ? `${teamName}-${name}` : name)}
                </div>
              </div>
            </div>

            {/* 提供商 / 模型 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: 8,
              }}
            >
              {metricCard(
                "provider",
                "提供商",
                sessionInfo.providerID || "—",
                "server",
              )}
              {metricCard(
                "model",
                "模型",
                sessionInfo.modelID || sessionInfo.modelName || "—",
                "cpu",
                { accent: "var(--color-accent-text)" },
              )}
            </div>

            {/* 上下文窗口与使用率 */}
            <div
              style={{
                padding: "8px 9px",
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ display: "inline-flex", color: neutral[500] }}>
                  <PanelIcon name="gauge" size={13} />
                </span>
                <span style={{ fontSize: 11, color: neutral[500] }}>
                  上下文限制
                </span>
                <span
                  data-testid="group-member-context-session-context-limit"
                  style={{
                    marginLeft: "auto",
                    fontSize: 12,
                    fontWeight: 600,
                    color: neutral[700],
                  }}
                >
                  {formatNumber(sessionInfo.contextLimit)}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ display: "inline-flex", color: neutral[500] }}>
                  <PanelIcon name="percent" size={13} />
                </span>
                <span style={{ fontSize: 11, color: neutral[500] }}>
                  使用率
                </span>
                <span
                  data-testid="group-member-context-session-usage"
                  style={{
                    marginLeft: "auto",
                    fontSize: 12,
                    fontWeight: 700,
                    color:
                      typeof sessionInfo.usagePercent === "number"
                        ? "var(--color-accent-text)"
                        : neutral[500],
                  }}
                >
                  {typeof sessionInfo.usagePercent === "number"
                    ? `${sessionInfo.usagePercent}%`
                    : "—"}
                </span>
              </div>
              {typeof sessionInfo.usagePercent === "number" && (
                <div
                  style={{
                    height: 4,
                    borderRadius: radius.pill,
                    backgroundColor: neutral[200],
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(0, Math.min(100, sessionInfo.usagePercent))}%`,
                      height: "100%",
                      borderRadius: radius.pill,
                      backgroundColor: "var(--color-primary)",
                    }}
                  />
                </div>
              )}
            </div>

            {/* 词元统计 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: 8,
              }}
            >
              {metricCard(
                "total-tokens",
                "词元总数",
                formatNumber(sessionInfo.totalTokens),
                "database",
                { accent: "var(--color-accent-text)" },
              )}
              {metricCard(
                "input",
                "输入词元",
                formatNumber(tokens.input),
                "arrowDown",
              )}
              {metricCard(
                "output",
                "输出词元",
                formatNumber(tokens.output),
                "arrowUp",
              )}
              {metricCard(
                "reasoning",
                "推理词元",
                formatNumber(tokens.reasoning),
                "sparkles",
              )}
              {metricCard(
                "cache",
                "缓存词元（读/写）",
                `${formatNumber(tokens.cache?.read ?? 0)} / ${formatNumber(tokens.cache?.write ?? 0)}`,
                "save",
                { span: true },
              )}
            </div>

            {/* 消息与成本 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: 8,
              }}
            >
              {metricCard(
                "message-count",
                "消息数",
                formatNumber(sessionInfo.messageCount),
                "message",
              )}
              {metricCard(
                "user-count",
                "用户消息",
                formatNumber(sessionInfo.userMessageCount),
                "user",
              )}
              {metricCard(
                "assistant-count",
                "助手消息",
                formatNumber(sessionInfo.assistantMessageCount),
                "bot",
              )}
              {metricCard(
                "cost",
                "总成本",
                typeof sessionInfo.cost === "number"
                  ? `US$${sessionInfo.cost.toFixed(2)}`
                  : "—",
                "dollar",
                { accent: "#059669" },
              )}
            </div>

            {/* 时间 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: 8,
              }}
            >
              {metricCard(
                "created",
                "创建时间",
                formatSessionTime(sessionInfo.createdAt),
                "calendar",
              )}
              {metricCard(
                "updated",
                "最后活动",
                formatSessionTime(sessionInfo.updatedAt),
                "clock",
              )}
            </div>
          </div>
        )}
      </div>

      {/* 席位/身份信息：与上方「模型会话」同款图标标题 + 卡片分组 */}
      <div
        style={{
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.md,
          display: "flex",
          flexDirection: "column",
          gap: space.sm,
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ display: "inline-flex", color: neutral[500] }}>
            <PanelIcon name="id" size={14} />
          </span>
          <span
            style={{
              fontSize: fontSize.xs,
              fontWeight: 700,
              color: neutral[700],
            }}
          >
            席位信息
          </span>
        </div>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: space.sm,
            borderRadius: radius.lg,
            backgroundColor: neutral[50],
            border: `1px solid ${neutral[100]}`,
            minWidth: 0,
          }}
        >
          {infoCard("Agent", agentName, "group-member-context-agent", "bot")}
          {infoCard("席位 ID", seat.id, "group-member-context-seat", "id")}
          {seat.workDir
            ? infoCard("工作目录", seat.workDir, undefined, "folder")
            : null}
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 6,
              padding: "2px 2px 0",
              fontSize: 12,
              color: neutral[500],
              lineHeight: 1.6,
            }}
          >
            <span
              style={{
                display: "inline-flex",
                color: neutral[500],
                marginTop: 2,
              }}
            >
              <PanelIcon name="message" size={13} />
            </span>
            <span>
              当前列表只显示该成员的完整会话（含思考与工具调用）。
              点「返回团队」回到团队消息视图。
            </span>
          </div>
        </div>
      </div>
    </aside>
  );
}

function MemberContextPanel({
  member,
  session,
  teamName,
  onReset,
  resetting,
  width = 300,
}: {
  member?: MemberDetailDto;
  session?: MemberDetailDto["session"];
  teamName: string | null;
  onReset: () => void;
  resetting: boolean;
  /** 面板宽度（由外层 PanelShell 的可拖拽宽度驱动）。 */
  width?: number;
}) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState(member?.agentId ?? "");
  const [modelId, setModelId] = useState(member?.defaultModelId ?? "");
  const [workerId, setWorkerId] = useState(member?.preferredWorkerId ?? "");
  const [workerHint, setWorkerHint] = useState<string | null>(null);
  const [migrationFeedback, setMigrationFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  useEffect(() => {
    setAgentId(member?.agentId ?? "");
    setModelId(member?.defaultModelId ?? "");
    setWorkerId(member?.preferredWorkerId ?? "");
  }, [
    member?.id,
    member?.agentId,
    member?.defaultModelId,
    member?.preferredWorkerId,
  ]);
  useEffect(() => {
    if (!workerHint) return undefined;
    const timer = setTimeout(() => setWorkerHint(null), 5000);
    return () => clearTimeout(timer);
  }, [workerHint]);
  useEffect(() => {
    setMigrationFeedback(null);
  }, [member?.id, workerId]);
  const agentsQuery = useQuery({
    queryKey: ["agents", "chat-member-panel"],
    queryFn: () =>
      api.get<{
        items: Array<{ id: string; name: string; agentKey: string | null }>;
      }>("/agents", { query: { page: 1, pageSize: 100 } }),
    enabled: !!member,
  });
  const modelsQuery = useQuery({
    queryKey: ["models", "chat-member-panel"],
    queryFn: () => fetchAllAvailableModels(),
    enabled: !!member,
  });
  const workersQuery = useQuery({
    queryKey: ["workers", "chat-member-panel"],
    queryFn: () =>
      api.get<Array<{ id: string; name: string | null; status: string }>>(
        "/workers",
      ),
    enabled: !!member,
  });
  const currentWorker =
    (workersQuery.data ?? []).find((w) => w.id === session?.workerId) ?? null;
  const saveMemberConfig = useMutation({
    mutationFn: (updates: {
      agentId?: string;
      defaultModelId?: string;
      preferredWorkerId?: string;
    }) => membersApi.update(member!.id, updates),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["member", member?.id] });
      qc.invalidateQueries({ queryKey: ["members"] });
      invalidateConversationsDebounced(qc);
    },
  });
  const migrateSession = useMutation({
    mutationFn: (input: { sessionId: string; workerId: string }) =>
      sessionsApi.migrateWorker(input.sessionId, input.workerId),
    onSuccess: (res) => {
      const target = (workersQuery.data ?? []).find(
        (w) => w.id === res.targetWorkerId,
      );
      const targetLabel = target?.name ?? res.targetWorkerId;
      if (res.migrated) {
        setMigrationFeedback({
          kind: "success",
          text: `会话已迁移到「${targetLabel}」`,
        });
        qc.invalidateQueries({ queryKey: ["member", member?.id] });
        qc.invalidateQueries({ queryKey: ["members"] });
        qc.invalidateQueries({ queryKey: ["team-member-session-info"] });
      } else {
        const reasonText = migrationReasonLabel(res.reason);
        setMigrationFeedback({
          kind: "error",
          text: res.error ? `${reasonText}：${res.error}` : reasonText,
        });
      }
    },
    onError: (err) => {
      setMigrationFeedback({ kind: "error", text: errorText(err) });
    },
  });

  return (
    <aside
      data-testid="member-context-panel"
      style={{
        width,
        flexShrink: 0,
        minHeight: 0,
        overflow: "auto",
        backgroundColor: "var(--color-surface)",
        borderLeft: `1px solid ${neutral[200]}`,
        padding: space.lg,
        display: "flex",
        flexDirection: "column",
        gap: space.md,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: space.md,
          borderRadius: radius.lg,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[200]}`,
        }}
      >
        <AgentAvatar role={toRoleKey(member?.role?.key ?? null)} size="md" />
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: fontSize.md,
              fontWeight: 700,
              color: neutral[900],
            }}
          >
            {member?.name ?? "成员"}
          </div>
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            {member?.role?.name ?? "成员"} ·{" "}
            {member?.status === "active" ? "启用中" : "已停用"}
          </div>
        </div>
      </div>

      <div
        style={{
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.sm,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          全局会话（只读）
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "76px 1fr",
            gap: "4px 8px",
            fontSize: fontSize.xs,
          }}
        >
          <span style={{ color: neutral[500] }}>状态</span>
          <span
            style={{
              color:
                session?.busyState === "running"
                  ? "var(--color-warn-text)"
                  : "var(--color-accent-text)",
            }}
          >
            {session
              ? session.busyState === "running"
                ? "处理中"
                : "空闲"
              : "未建立"}
          </span>
          <span style={{ color: neutral[500] }}>会话 id</span>
          <span
            style={{
              color: neutral[700],
              fontFamily: fontFamily.mono,
              wordBreak: "break-all",
            }}
          >
            {session?.id ?? "—"}
          </span>
          <span style={{ color: neutral[500] }}>最近活跃群</span>
          <span style={{ color: neutral[700] }}>
            {member?.groups?.find((g) => g.teamId === session?.currentTeamId)
              ?.teamName ??
              teamName ??
              "—"}
          </span>
          <span style={{ color: neutral[500] }}>最近结果</span>
          <span style={{ color: neutral[700] }}>
            {session?.lastTurnOutcome ?? "—"}
          </span>
        </div>
        <div style={{ fontSize: 12, color: neutral[500], lineHeight: 1.6 }}>
          跨群共享同一会话；会话不随任务完成自动重置，只可手动重置。
        </div>
      </div>

      <div
        style={{
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.sm,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span
            style={{
              fontSize: fontSize.xs,
              fontWeight: 700,
              color: neutral[700],
            }}
          >
            运行配置
          </span>
          <span style={{ flex: 1 }} />
          <span
            data-testid="member-config-autosave"
            style={{
              fontSize: 12,
              color: saveMemberConfig.isPending
                ? "var(--color-warn-text)"
                : neutral[500],
            }}
          >
            {saveMemberConfig.isPending ? "保存中…" : "修改自动保存"}
          </span>
        </div>
        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ fontSize: 12, color: neutral[500] }}>执行 Agent</span>
          <select
            value={agentId}
            onChange={(e) => {
              const v = e.target.value;
              setAgentId(v);
              if (member) saveMemberConfig.mutate({ agentId: v || undefined });
            }}
            style={{
              padding: "5px 8px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.xs,
              color: neutral[700],
              fontFamily: fontFamily.body,
            }}
          >
            {!agentId && <option value="">跟随岗位默认</option>}
            {(agentsQuery.data?.items ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ fontSize: 12, color: neutral[500] }}>默认模型</span>
          <SearchableSelect
            testId="member-model-select"
            value={modelId}
            onChange={(v) => {
              setModelId(v);
              if (member)
                saveMemberConfig.mutate({ defaultModelId: v || undefined });
            }}
            placeholder="跟随 Agent / Worker"
            searchPlaceholder="搜索模型 / provider"
            options={[
              { value: "", label: "跟随 Agent / Worker" },
              ...(modelsQuery.data ?? []).map((m) => ({
                value: m.id,
                label: `${m.providerID} · ${m.name}`,
                keywords: `${m.providerID} ${m.name}`,
              })),
            ]}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <span style={{ fontSize: 12, color: neutral[500] }}>
            首选 Worker 节点
          </span>
          <select
            value={workerId}
            onChange={(e) => {
              const v = e.target.value;
              const changed = v !== (member?.preferredWorkerId ?? "");
              setWorkerId(v);
              if (member) {
                saveMemberConfig.mutate(
                  { preferredWorkerId: v || undefined },
                  {
                    onSuccess: () => {
                      if (changed) {
                        setWorkerHint(
                          "已更新首选 Worker；历史上下文将在下一轮对话时自动迁移（需开启会话迁移）",
                        );
                      }
                    },
                  },
                );
              }
            }}
            style={{
              padding: "5px 8px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.xs,
              color: neutral[700],
              fontFamily: fontFamily.body,
            }}
          >
            <option value="">自动调度</option>
            {(workersQuery.data ?? []).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name ?? "未命名节点"}
                {w.status !== "online" ? "（离线）" : ""}
              </option>
            ))}
          </select>
        </label>
        {workerHint && (
          <span
            data-testid="member-worker-hint"
            role="status"
            style={{
              fontSize: 11,
              color: "var(--color-accent-text)",
              lineHeight: 1.5,
            }}
          >
            {workerHint}
          </span>
        )}
        <button
          type="button"
          data-testid="member-migrate-session"
          disabled={!session?.id || !workerId || migrateSession.isPending}
          title={
            !session?.id
              ? "尚未建立会话，无需迁移"
              : !workerId
                ? "请先选择目标 Worker"
                : "将当前会话迁移到所选 Worker 节点"
          }
          onClick={() => {
            if (!session?.id || !workerId) return;
            migrateSession.mutate({ sessionId: session.id, workerId });
          }}
          style={{
            padding: "5px 8px",
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[700],
            fontSize: fontSize.xs,
            fontFamily: fontFamily.body,
            cursor:
              !session?.id || !workerId || migrateSession.isPending
                ? "not-allowed"
                : "pointer",
            opacity: !session?.id || !workerId ? 0.55 : 1,
          }}
        >
          {migrateSession.isPending ? "迁移中…" : "迁移会话"}
        </button>
        {migrationFeedback && (
          <span
            data-testid="member-migrate-session-feedback"
            role={migrationFeedback.kind === "error" ? "alert" : "status"}
            style={{
              fontSize: 11,
              lineHeight: 1.5,
              color:
                migrationFeedback.kind === "error"
                  ? "var(--color-danger-text)"
                  : "#059669",
            }}
          >
            {migrationFeedback.text}
          </span>
        )}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "76px 1fr",
            gap: "4px 8px",
            fontSize: fontSize.xs,
          }}
        >
          <span style={{ color: neutral[500] }}>当前节点</span>
          <span style={{ color: neutral[700] }}>
            {currentWorker
              ? `${currentWorker.name ?? "未命名节点"}（${currentWorker.status}）`
              : (session?.workerId ?? "尚未绑定")}
          </span>
          <span style={{ color: neutral[500] }}>私有目录</span>
          <span
            style={{
              color: neutral[700],
              fontFamily: fontFamily.mono,
              wordBreak: "break-all",
            }}
          >
            {member?.privateWorkDir ?? "—"}
          </span>
          <span style={{ color: neutral[500] }}>所在群聊</span>
          <span style={{ color: neutral[700] }}>
            {member?.groupCount ?? 0} 个
          </span>
        </div>
        {saveMemberConfig.isError && (
          <span style={{ fontSize: 12, color: "var(--color-danger-text)" }}>
            {errorText(saveMemberConfig.error)}
          </span>
        )}
      </div>

      {(member?.groups ?? []).length > 0 && (
        <div
          style={{
            borderTop: `1px solid ${neutral[100]}`,
            paddingTop: space.sm,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            所在群聊
          </div>
          {(member?.groups ?? []).map((g) => (
            <a
              key={g.teamId}
              href={`/chat?c=${encodeURIComponent(`group:${g.teamId}`)}`}
              style={{
                textDecoration: "none",
                display: "flex",
                justifyContent: "space-between",
                fontSize: fontSize.xs,
                color: "var(--color-accent-text)",
                padding: "4px 8px",
                borderRadius: radius.sm,
                backgroundColor:
                  "color-mix(in srgb, var(--color-primary) 6%, transparent)",
              }}
            >
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {g.teamName ?? "未知团队"}
              </span>
              <span style={{ color: neutral[500] }}>#{g.seq}</span>
            </a>
          ))}
        </div>
      )}

      {(member?.notificationChannels ?? []).length > 0 && (
        <div
          style={{
            borderTop: `1px solid ${neutral[100]}`,
            paddingTop: space.sm,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            通知渠道
          </div>
          {(member?.notificationChannels ?? []).map((ch) => (
            <span
              key={ch.id}
              style={{
                fontSize: fontSize.xs,
                color: ch.enabled ? neutral[700] : neutral[500],
              }}
            >
              {ch.name} <span style={{ color: neutral[500] }}>({ch.type})</span>
            </span>
          ))}
        </div>
      )}

      <div
        style={{
          marginTop: "auto",
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.sm,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <a
          href={`/tasks/new?teamId=${member?.groups?.[0]?.teamId ?? ""}`}
          style={{
            textAlign: "center",
            padding: "6px 10px",
            borderRadius: radius.md,
            border: "none",
            backgroundColor: "#2563EB",
            color: "#FFF",
            fontSize: fontSize.xs,
            fontWeight: 700,
            textDecoration: "none",
          }}
        >
          发任务
        </a>
        <button
          type="button"
          data-testid="reset-global-session"
          disabled={resetting}
          onClick={onReset}
          style={{
            padding: "6px 10px",
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: "var(--color-warn-text)",
            fontSize: fontSize.xs,
            fontWeight: 600,
            cursor: resetting ? "default" : "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          {resetting ? "重置中…" : "重置全局会话"}
        </button>
        <a
          href="/members"
          style={{
            textAlign: "center",
            padding: "6px 10px",
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            color: "var(--color-accent-text)",
            fontSize: fontSize.xs,
            fontWeight: 600,
            textDecoration: "none",
          }}
        >
          打开成员库 →
        </a>
      </div>
    </aside>
  );
}

function MemberSidePanel({
  member,
  fallbackTitle,
}: {
  member?: MemberDetailDto;
  fallbackTitle: string;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.md }}>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
        <AgentAvatar role={toRoleKey(member?.role?.key ?? null)} size="md" />
        <div>
          <div
            style={{
              fontSize: fontSize.md,
              fontWeight: 700,
              color: neutral[900],
            }}
          >
            {member?.name ?? fallbackTitle}
          </div>
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            {member?.role?.name ?? "成员"} ·{" "}
            {member?.status === "active" ? "启用中" : "已停用"}
          </div>
        </div>
      </div>
      <div
        style={{
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.sm,
          display: "grid",
          gridTemplateColumns: "76px 1fr",
          gap: "6px 8px",
          fontSize: fontSize.xs,
        }}
      >
        <span style={{ color: neutral[500] }}>绑定 Agent</span>
        <span style={{ color: neutral[700] }}>
          {member?.agent?.name ?? "—"}
        </span>
        <span style={{ color: neutral[500] }}>默认模型</span>
        <span style={{ color: neutral[700] }}>
          {member?.defaultModel?.name ?? "—"}
        </span>
        <span style={{ color: neutral[500] }}>私有目录</span>
        <span
          style={{
            color: neutral[700],
            fontFamily: fontFamily.mono,
            wordBreak: "break-all",
          }}
        >
          {member?.privateWorkDir ?? "—"}
        </span>
        <span style={{ color: neutral[500] }}>所在群聊</span>
        <span style={{ color: neutral[700] }}>
          {member?.groupCount ?? 0} 个
        </span>
      </div>
      <div
        style={{
          fontSize: 12,
          color: neutral[500],
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.sm,
        }}
      >
        全局会话状态、重置入口与通知渠道绑定将在 P3/P5 接入。
      </div>
    </div>
  );
}

function errorText(err: unknown): string {
  if (isApiError(err)) return err.message;
  return err instanceof Error ? err.message : "操作失败";
}

function migrationReasonLabel(
  reason: MigrateWorkerResult["reason"],
): string {
  switch (reason) {
    case "disabled":
      return "未开启会话迁移";
    case "not_opencode":
      return "当前引擎不支持会话迁移";
    case "source_offline":
      return "源节点离线";
    case "no_instance_ref":
      return "当前会话没有可迁移的引擎会话";
    case "same_worker":
      return "目标节点与当前节点相同";
    case "locked":
      return "会话正在迁移或被占用，请稍后重试";
    case "busy":
      return "会话正在处理中，请等待当前轮次结束";
    case "pending_questions":
      return "存在待回答的问题，请先处理后迁移";
    case "export_failed":
      return "导出会话失败";
    case "import_failed":
      return "导入会话失败";
    case "bind_failed":
      return "绑定目标会话失败";
    case "degraded":
      return "迁移失败，已降级为平台记录";
    default:
      return "会话迁移未执行";
  }
}
