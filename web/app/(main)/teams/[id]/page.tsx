"use client";

/**
 * 团队详情页（Task 11）
 * =============================================
 * - 团队信息（name/description/reuseSession 开关 version 乐观锁）
 * - 当前任务卡片（currentTaskId）
 * - 当前任务卡（currentTaskId 聚焦指针 + 状态徽章；并行化后无队列预览）
 * - 成员列表（alias/workDir 行内编辑，增删改；多实例支持）
 * - 删除团队（执行中任务时禁用；其余关联任务随团队级联删除，确认框列出任务）
 * - 添加成员：ROLE-first 岗位选择（来源 GET /agent-roles；role-only 提交，
 *   外部绑定岗位由服务端落到平台占位系统 Agent，前端不再索要执行 Agent）
 */
import { useEffect, useState, type CSSProperties } from "react";
import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRealtimeEvents } from "@/hooks/use-realtime";
import { useAuthStore } from "@/lib/stores/authStore";
import { isApiError } from "@/lib/errors";
import { api } from "@/lib/api";
import { teamsApi, type TeamDto, type TeamMemberDto } from "@/src/api/teams";
import { agentRolesApi, type AgentRoleDto } from "@/src/api/agent-roles";
import { membersApi, type MemberDto } from "@/src/api/members";
import { UserMembersSection } from "./user-members";
import { AgentAvatar, ConfirmDialog, SectionTitle } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import {
  type RoleKey,
  ROLE_KEYS,
  neutral,
  roles,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 团队详情页排版与交互态（避免大面积虚线/高饱和描边堆叠） */
const teamCss = `
.team-name-input {
  border: 1px solid transparent;
  background: transparent;
  transition: border-color .15s ease, background-color .15s ease, box-shadow .15s ease;
}
.team-name-input:hover { border-color: var(--color-border); }
.team-name-input:focus {
  outline: none;
  border-color: var(--color-primary);
  background-color: var(--color-surface);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.team-desc-input {
  border: 1px solid transparent;
  background: transparent;
  transition: border-color .15s ease, background-color .15s ease, box-shadow .15s ease;
}
.team-desc-input:hover { border-color: var(--color-border); }
.team-desc-input:focus {
  outline: none;
  border-color: var(--color-primary);
  background-color: var(--color-surface);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.team-input,
.team-select {
  transition: border-color .15s ease, box-shadow .15s ease;
}
.team-input:hover,
.team-select:hover { border-color: var(--color-neutral-300); }
.team-input:focus,
.team-select:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.team-member-row { transition: border-color .15s ease, box-shadow .15s ease; }
.team-member-row:hover {
  border-color: color-mix(in srgb, var(--color-primary) 22%, var(--color-border));
}
.team-btn-secondary {
  transition: background-color .15s ease, border-color .15s ease, color .15s ease;
}
.team-btn-secondary:hover:not(:disabled) {
  background-color: var(--color-neutral-50);
  border-color: var(--color-neutral-300);
}
.team-btn-subtle {
  transition: background-color .15s ease, border-color .15s ease;
}
.team-btn-subtle:hover:not(:disabled) {
  background-color: color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.team-btn-primary {
  transition: background-color .15s ease, opacity .15s ease;
}
.team-btn-primary:hover:not(:disabled) {
  background-color: var(--color-primary-hover);
}
.team-ghost-danger {
  transition: background-color .15s ease, color .15s ease;
}
.team-ghost-danger:hover:not(:disabled) {
  background-color: var(--color-danger-soft);
}
.team-link-btn {
  transition: color .15s ease, background-color .15s ease;
}
.team-link-btn:hover { color: var(--color-accent-text); }
@media (max-width: 860px) {
  .team-setting-row { grid-template-columns: 1fr !important; align-items: start !important; gap: 8px !important; }
  .team-member-fields { padding-left: 0 !important; grid-template-columns: 1fr !important; }
}
`;

/** GET /workers 条目（团队首选 worker 选择 + 在线态）。 */
interface ApiWorkerRow {
  id: string;
  name: string | null;
  status: string;
}

/** GET /users 条目（MCP 固定身份选择器只需要展示字段）。 */
interface WorkspaceUserRow {
  id: string;
  username: string;
  displayName: string;
  enabled: boolean;
}

function toAvatarRole(role: string | null): RoleKey {
  return role && (ROLE_KEYS as readonly string[]).includes(role as RoleKey) ? (role as RoleKey) : "developer";
}

function MemberRow({
  member,
  roleKey,
  isMain,
  onSave,
  onRemove,
  onSetMain,
}: {
  member: TeamMemberDto;
  roleKey: RoleKey;
  isMain: boolean;
  onSave: (payload: { alias?: string; workDir?: string }) => void;
  onRemove: () => void;
  onSetMain: () => void;
}) {
  const [alias, setAlias] = useState(member.alias ?? "");
  const [workDir, setWorkDir] = useState(member.workDir ?? "");
  const dirty = alias !== (member.alias ?? "") || workDir !== (member.workDir ?? "");
  useEffect(() => {
    setAlias(member.alias ?? "");
    setWorkDir(member.workDir ?? "");
  }, [member.alias, member.workDir]);
  const theme = roles[roleKey];
  const displayName = member.member?.name ?? member.alias ?? member.agent?.name ?? "未命名成员";

  const pill: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    height: 20,
    padding: "0 8px",
    borderRadius: radius.pill,
    fontSize: fontSize.xs,
    fontWeight: 500,
    lineHeight: 1,
    whiteSpace: "nowrap",
    ...baseFont,
  };

  return (
    <div
      data-testid="member-row"
      data-member-id={member.id}
      data-main={isMain ? "true" : "false"}
      className="team-member-row"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.md,
        padding: `${space.md}px ${space.xs}px`,
        borderRadius: 0,
        backgroundColor: isMain ? "color-mix(in srgb, var(--color-warn-text) 4%, transparent)" : "transparent",
        border: "none",
        borderBottom: `1px solid ${neutral[100]}`,
        boxShadow: "none",
        ...baseFont,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.md, minWidth: 0 }}>
        <AgentAvatar role={roleKey} size="md" />
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span
              style={{
                fontSize: fontSize.md,
                fontWeight: 600,
                color: neutral[900],
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: 240,
              }}
            >
              {displayName}
            </span>
            <span style={{ ...pill, color: theme.color, backgroundColor: theme.bg, border: `1px solid ${theme.border}` }}>
              {theme.label}
            </span>
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>#{member.seq}</span>
            {member.member ? (
              <span style={{ ...pill, color: neutral[500], backgroundColor: neutral[100], border: `1px solid ${neutral[200]}` }}>
                平台成员
              </span>
            ) : (
              <span
                style={{
                  ...pill,
                  color: "var(--color-warn-text)",
                  backgroundColor: "var(--color-warn-bg)",
                  border: "1px solid var(--color-warn-border)",
                }}
              >
                未关联成员
              </span>
            )}
            {isMain ? (
              <span
                data-testid="main-badge"
                style={{
                  ...pill,
                  fontWeight: 600,
                  color: "var(--color-warn-text)",
                  backgroundColor: "var(--color-warn-bg)",
                  border: "1px solid var(--color-warn-border)",
                }}
              >
                ★ 主 Agent
              </span>
            ) : (
              <button
                type="button"
                data-testid="set-main-agent"
                onClick={onSetMain}
                className="team-link-btn"
                style={{
                  border: "none",
                  background: "none",
                  color: neutral[500],
                  cursor: "pointer",
                  padding: "2px 4px",
                  fontSize: fontSize.xs,
                  fontWeight: 500,
                  fontFamily: fontFamily.body,
                }}
              >
                设为主
              </button>
            )}
          </div>
          <span
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: 420,
            }}
          >
            {member.agent?.name ?? member.member?.name ?? member.alias ?? "未命名 Agent"}
            {member.alias && member.alias !== (member.agent?.name ?? "")
              ? ` · ${member.alias}`
              : ""}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="member-save"
            disabled={!dirty}
            onClick={() => onSave({ alias: alias.trim() || undefined, workDir: workDir.trim() || undefined })}
            style={{
              height: 30,
              padding: "0 12px",
              borderRadius: radius.sm,
              border: dirty ? "1px solid transparent" : `1px solid ${neutral[200]}`,
              backgroundColor: dirty ? "var(--color-primary)" : "transparent",
              color: dirty ? "#FFFFFF" : neutral[500],
              fontSize: fontSize.xs,
              fontWeight: 600,
              cursor: dirty ? "pointer" : "default",
              fontFamily: fontFamily.body,
              whiteSpace: "nowrap",
            }}
          >
            保存修改
          </button>
          <button
            type="button"
            data-testid="member-remove"
            onClick={onRemove}
            title="移除成员"
            className="team-btn-secondary"
            style={{
              height: 30,
              padding: "0 10px",
              borderRadius: radius.sm,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[500],
              cursor: "pointer",
              fontSize: fontSize.xs,
              fontFamily: fontFamily.body,
              whiteSpace: "nowrap",
            }}
          >
            移除
          </button>
        </div>
      </div>
      <div
        className="team-member-fields"
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(180px, 1fr) minmax(260px, 1.6fr)",
          gap: space.md,
          paddingLeft: 44,
        }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>群内别名</span>
          <input
            data-testid="member-alias-input"
            className="team-input"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder="例如：架构-老周"
            aria-label="成员别名"
            style={{
              height: 34,
              padding: "0 10px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],
              fontFamily: fontFamily.body,
            }}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>团队工作目录</span>
          <input
            data-testid="member-workdir-input"
            className="team-input"
            value={workDir}
            onChange={(e) => setWorkDir(e.target.value)}
            placeholder="/data/vteam-worker/…"
            aria-label="工作目录"
            style={{
              height: 34,
              padding: "0 10px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: neutral[50],
              fontSize: fontSize.sm,
              color: neutral[700],
              fontFamily: fontFamily.mono,
            }}
          />
        </label>
      </div>
    </div>
  );
}

export default function TeamDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const userId = useAuthStore((state) => state.user?.id);
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [showAddMember, setShowAddMember] = useState(false);
  /** D17 双入口：默认从成员库选，保留按岗位新建兼容旧形状 */
  const [addMode, setAddMode] = useState<"members" | "roles">("members");
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const [selectedRoleId, setSelectedRoleId] = useState("");
  const [addAlias, setAddAlias] = useState("");
  const [addWorkDir, setAddWorkDir] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  /** 有执行中任务 → 二次确认强制删除（服务端 409 TEAM_TASK_RUNNING 后弹出）。 */
  const [forceDeleteConfirm, setForceDeleteConfirm] = useState(false);
  const [removeConfirm, setRemoveConfirm] = useState<TeamMemberDto | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [workerHint, setWorkerHint] = useState<string | null>(null);
  useEffect(() => {
    if (!workerHint) return undefined;
    const timer = setTimeout(() => setWorkerHint(null), 5000);
    return () => clearTimeout(timer);
  }, [workerHint]);

  const teamQuery = useQuery({
    queryKey: ["team", id],
    queryFn: () => teamsApi.get(id),
    enabled: !!id,
  });

  // ROLE-first：岗位为添加成员的主选择器（唯一来源 GET /agent-roles，与面板同口径）。
  const rolesQuery = useQuery({
    queryKey: ["agent-roles"],
    queryFn: () => agentRolesApi.list({ page: 1, pageSize: 100 }),
    enabled: showAddMember,
    retry: false,
  });
  const roleItems: AgentRoleDto[] = rolesQuery.data?.items ?? [];

  const addMembersQuery = useQuery({
    queryKey: ["members", "team-add"],
    queryFn: () => membersApi.list({ page: 1, pageSize: 100, status: "active" }),
    enabled: showAddMember && addMode === "members",
  });
  const addMemberOptions = addMembersQuery.data?.items ?? [];
  const roleLabelOf = (r: AgentRoleDto): string =>
    r.defaultAgentId ? `${r.name}` : r.defaultOpencodeAgentName ? `${r.name}（外部）` : r.name;

  // worker 列表：GET /workers（团队首选 worker 选择数据源，复用 ["workers"] 缓存，不新造请求）
  const workersQuery = useQuery({
    queryKey: ["workers"],
    queryFn: () => api.get<ApiWorkerRow[]>("/workers"),
    enabled: !!id,
  });
  const workers = workersQuery.data ?? [];
  // MCP 固定身份候选：当前空间用户，再按团队成员过滤（与 user-members 同一查询键）
  const usersQuery = useQuery({
    queryKey: ["workspace-users"],
    queryFn: () =>
      api.get<{ items: WorkspaceUserRow[] }>("/users", {
        query: { page: 1, pageSize: 200 },
      }),
    enabled: !!id,
    staleTime: 60_000,
  });
  // 在线优先 + 展示名排序（与 agents 页/模型页同一惯例）
  const sortedWorkers = [...workers].sort((a, b) => {
    if (a.status !== "offline" && b.status === "offline") return -1;
    if (a.status === "offline" && b.status !== "offline") return 1;
    return (a.name ?? a.id).localeCompare(b.name ?? b.id);
  });

  const team: TeamDto | undefined = teamQuery.data;
  /** 已在群内的成员不再出现在添加下拉里（避免重复入群 409） */
  const usedMemberIds = new Set(
    (team?.members ?? [])
      .map((m) => m.memberId)
      .filter((id): id is string => !!id),
  );
  /** 席位 roleId → AgentRole.key（头像配色/岗位徽章用；旧席位无匹配时兜底 developer）。 */
  const roleKeyById = new Map(roleItems.map((r) => [r.id, r.key]));
  const currentTaskId = team?.currentTaskId ?? null;
  // 悬空软引用（节点已删除）：当前值不在清单里时仍以原始 id 渲染占位项，不得回退成空选中
  const danglingWorkerId = team?.preferredWorkerId && !workers.some((w) => w.id === team.preferredWorkerId)
    ? team.preferredWorkerId
    : null;

  useRealtimeEvents({
    scope: `team:${id},global`,
    enabled: !!id && !!userId,
    onTeamChanged: (payload) => {
      queryClient.invalidateQueries({ queryKey: ["team", id], exact: true });
      if (currentTaskId && payload.taskId === currentTaskId) {
        queryClient.invalidateQueries({ queryKey: ["task", currentTaskId], exact: true });
      }
    },
    onTaskStatusChanged: (payload) => {
      queryClient.invalidateQueries({ queryKey: ["team", id], exact: true });
      queryClient.invalidateQueries({ queryKey: ["team-tasks", id], exact: true });
      if (currentTaskId && payload.taskId === currentTaskId) {
        queryClient.invalidateQueries({ queryKey: ["task", currentTaskId], exact: true });
        queryClient.invalidateQueries({ queryKey: ["task", currentTaskId, "artifacts"], exact: true });
        queryClient.invalidateQueries({ queryKey: ["task-issues", currentTaskId] });
        queryClient.invalidateQueries({ queryKey: ["questions", currentTaskId, "pending"], exact: true });
      }
    },
  });

  useEffect(() => {
    if (team) { setEditName(team.name); setEditDesc(team.description ?? ""); }
  }, [team]);

  // 只有真正占用执行资源的任务会触发「强制删除」二次确认（pending_review 已执行完，不拦）
  const RUNNING_TASK_STATUS = ["in_progress", "blocked"];
  const hasRunningTask = !!team && RUNNING_TASK_STATUS.includes(team.currentTaskStatus ?? "");
  const hasTasks = !!team && !!team.currentTaskId;
  // 删除恒可用（产品确认 2026-11-10）：有执行中任务时走二次确认强制删除，而不是禁用按钮
  const deletable = !!team;

  const patchMutation = useMutation({
    mutationFn: (payload: { name?: string; description?: string | null; reuseSession?: boolean; mainAgentMemberId?: string | null; preferredWorkerId?: string | null; mcpIdentityUserId?: string | null }) =>
      teamsApi.update(id, { ...payload, version: team?.version }),
  });

  const handleSetMainAgent = async (memberId: string) => {
    if (!team) return;
    setActionError(null);
    try {
      await patchMutation.mutateAsync({ mainAgentMemberId: memberId });
      queryClient.invalidateQueries({ queryKey: ["team", id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      setActionError(isApiError(err) ? err.message : "设置主 Agent 失败");
    }
  };

  const handleToggleReuse = async () => {
    if (!team) return;
    setActionError(null);
    try {
      await patchMutation.mutateAsync({ reuseSession: !team.reuseSession });
      queryClient.invalidateQueries({ queryKey: ["team", id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      setActionError(isApiError(err) ? err.message : "更新失败");
    }
  };

  // 团队级首选 worker：写既有 PATCH /teams/:id（带 version），成功后按既有键失效回显。
  const handleSetPreferredWorker = async (workerId: string) => {
    if (!team) return;
    const changed = (team.preferredWorkerId ?? "") !== workerId;
    setActionError(null);
    try {
      await patchMutation.mutateAsync({ preferredWorkerId: workerId || null });
      queryClient.invalidateQueries({ queryKey: ["team", id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      if (changed) {
        setWorkerHint(
          "已更新首选 Worker；历史上下文将在下一轮对话时自动迁移（需开启会话迁移）",
        );
      }
    } catch (err) {
      setActionError(isApiError(err) ? err.message : "更新失败");
    }
  };

  const handleSetMcpIdentity = async (userId: string) => {
    setActionError(null);
    try {
      await patchMutation.mutateAsync({ mcpIdentityUserId: userId || null });
      queryClient.invalidateQueries({ queryKey: ["team", id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) {
      setActionError(isApiError(err) ? err.message : "更新 MCP 固定身份失败");
    }
  };

  const handleSaveName = async () => {    if (!team || editName.trim() === team.name && editDesc.trim() === (team.description ?? "")) return;
    if (!editName.trim()) { setActionError("团队名称不能为空"); return; }
    setActionError(null);
    try {
      await patchMutation.mutateAsync({ name: editName.trim(), description: editDesc.trim() || null });
      queryClient.invalidateQueries({ queryKey: ["team", id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    } catch (err) { setActionError(isApiError(err) ? err.message : "更新失败"); }
  };

  const addMutation = useMutation({
    mutationFn: () =>
      teamsApi.addMember(
        id,
        addMode === "members"
          ? {
              memberId: selectedMemberId,
              alias: addAlias.trim() || undefined,
              workDir: addWorkDir.trim() || undefined,
            }
          : {
              ...(selectedRoleId ? { roleId: selectedRoleId } : {}),
              alias: addAlias.trim() || undefined,
              workDir: addWorkDir.trim() || undefined,
            },
      ),
  });
  const handleAddMember = async () => {
    if (addMode === "members" && !selectedMemberId) {
      setActionError("请选择成员");
      return;
    }
    if (addMode === "roles" && !selectedRoleId) {
      setActionError("请选择岗位");
      return;
    }
    setActionError(null);
    try {
      await addMutation.mutateAsync();
      setShowAddMember(false);
      setSelectedMemberId("");
      setSelectedRoleId("");
      setAddAlias("");
      setAddWorkDir("");
      queryClient.invalidateQueries({ queryKey: ["team", id] });
    } catch (err) { setActionError(isApiError(err) ? err.message : "添加失败"); }
  };

  const updateMemberMutation = useMutation({
    mutationFn: ({ memberId, payload }: { memberId: string; payload: { alias?: string; workDir?: string } }) =>
      teamsApi.updateMember(id, memberId, payload),
  });
  const removeMemberMutation = useMutation({
    mutationFn: (memberId: string) => teamsApi.removeMember(id, memberId),
  });

  /**
   * 删除团队（两段式）：先不带 force；若服务端回 409 `TEAM_TASK_RUNNING`（有 in_progress/
   * blocked 任务），转成「强制删除」二次确认，用户确认后带 force 重放。
   */
  const deleteMutation = useMutation({
    mutationFn: (force?: boolean) => teamsApi.remove(id, { force }),
    onSuccess: () => router.push("/teams"),
    onError: (err) => {
      if (isApiError(err) && err.code === "TEAM_TASK_RUNNING") {
        setForceDeleteConfirm(true);
        setDeleteConfirm(false);
        return;
      }
      setActionError(isApiError(err) ? err.message : "删除失败");
      setDeleteConfirm(false);
      setForceDeleteConfirm(false);
    },
  });

  if (teamQuery.isPending) return <div data-testid="team-detail-loading" style={{ padding: space.xl, color: neutral[500], ...baseFont }}>加载中…</div>;
  if (teamQuery.isError) return (
    <div data-testid="team-detail-error" role="alert" style={{ padding: space.xl, ...baseFont, display: "flex", flexDirection: "column", gap: space.md }}>
      <span style={{ color: "var(--color-danger-text)" }}>{isApiError(teamQuery.error) ? teamQuery.error.message : "加载失败"}</span>
      <button type="button" onClick={() => teamQuery.refetch()} style={{ alignSelf: "flex-start", padding: `${space.sm}px ${space.lg}px`, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, background: "var(--color-surface)", cursor: "pointer", fontFamily: fontFamily.body }}>重试</button>
    </div>
  );
  if (!team) return null;

  const nameDirty =
    editName.trim() !== team.name ||
    editDesc.trim() !== (team.description ?? "");

  return (
    <div
      data-testid="team-detail-root"
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        padding: `${space.xl}px ${space.xl}px ${space.xxl}px`,
        overflow: "auto",
        ...baseFont,
      }}
    >
      <style>{teamCss}</style>
      <div style={{ width: "100%", maxWidth: 1040, display: "flex", flexDirection: "column", gap: space.lg }}>
        <button
          type="button"
          data-testid="back-to-teams"
          onClick={() => router.push("/teams")}
          className="team-link-btn"
          style={{
            alignSelf: "flex-start",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            border: "none",
            background: "transparent",
            color: neutral[500],
            fontSize: fontSize.sm,
            cursor: "pointer",
            padding: 0,
            fontFamily: fontFamily.body,
          }}
        >
          <Icon name="arrow-left" size={14} />
          返回团队列表
        </button>

        {/* 头卡：团队名称/描述 + 操作，下方为三行对齐的配置区 */}
        <section
          style={{
            padding: `${space.lg}px ${space.xl}px`,
            borderRadius: radius.lg,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[200]}`,
            boxShadow: shadow.sm,
            display: "flex",
            flexDirection: "column",
            gap: space.md,
            ...baseFont,
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: space.md, flexWrap: "wrap" }}>
            <div
              aria-hidden
              style={{
                width: 42,
                height: 42,
                borderRadius: radius.md,
                backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, var(--color-surface))",
                border: "1px solid color-mix(in srgb, var(--color-primary) 18%, transparent)",
                color: "var(--color-accent-text)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: fontSize.lg,
                fontWeight: 700,
                flexShrink: 0,
                marginTop: 2,
              }}
            >
              {(team.name.trim().slice(0, 1) || "团").toUpperCase()}
            </div>
            <div style={{ flex: 1, minWidth: 240, display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                <input
                  data-testid="team-name-edit"
                  className="team-name-input"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  aria-label="团队名称"
                  style={{
                    fontSize: 22,
                    fontWeight: 700,
                    color: neutral[900],
                    borderRadius: radius.md,
                    padding: "4px 8px",
                    marginLeft: -8,
                    fontFamily: fontFamily.display,
                    flex: "1 1 240px",
                    minWidth: 0,
                    maxWidth: 460,
                    lineHeight: 1.3,
                  }}
                />
                <button
                  type="button"
                  data-testid="team-save-name"
                  onClick={handleSaveName}
                  disabled={patchMutation.isPending || !nameDirty}
                  className="team-btn-secondary"
                  title={!nameDirty ? "当前没有未保存的修改" : undefined}
                  style={{
                    height: 30,
                    padding: "0 12px",
                    borderRadius: radius.sm,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: nameDirty ? neutral[700] : neutral[500],
                    fontSize: fontSize.xs,
                    fontWeight: 600,
                    cursor: patchMutation.isPending ? "default" : !nameDirty ? "default" : "pointer",
                    opacity: !nameDirty ? 0.6 : 1,
                    fontFamily: fontFamily.body,
                    flexShrink: 0,
                  }}
                >
                  {patchMutation.isPending ? "保存中…" : "保存修改"}
                </button>
              </div>
              <textarea
                data-testid="team-desc-edit"
                className="team-desc-input"
                value={editDesc}
                onChange={(e) => setEditDesc(e.target.value)}
                rows={1}
                placeholder="添加团队描述…"
                aria-label="团队描述"
                style={{
                  width: "100%",
                  maxWidth: 680,
                  boxSizing: "border-box",
                  padding: "4px 8px",
                  marginLeft: -8,
                  borderRadius: radius.md,
                  fontSize: fontSize.md,
                  color: neutral[500],
                  resize: "none",
                  lineHeight: 1.6,
                  fontFamily: fontFamily.body,
                }}
              />
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  flexWrap: "wrap",
                  fontSize: fontSize.xs,
                  color: neutral[500],
                  marginTop: 2,
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    height: 20,
                    padding: "0 7px",
                    borderRadius: radius.pill,
                    backgroundColor: neutral[100],
                    border: `1px solid ${neutral[200]}`,
                    fontFamily: fontFamily.mono,
                    fontSize: 11,
                    color: neutral[500],
                  }}
                >
                  v{team.version}
                </span>
                <span>更新于 {new Date(team.updatedAt).toLocaleString()}</span>
                <span>·</span>
                <span style={{ color: "var(--color-accent-text)", fontWeight: 600 }}>{team.members.length} 成员</span>
                <span>·</span>
                <span style={{ color: (team.activeTaskCount ?? 0) > 0 ? "var(--color-warn-text)" : neutral[500], fontWeight: 600 }}>
                  {team.activeTaskCount ?? 0} 进行中
                </span>
                {hasRunningTask && (
                  <span data-testid="delete-force-hint" style={{ color: "var(--color-warn-text)" }}>
                    · 有执行中的任务，删除需二次确认强制删除
                  </span>
                )}
                {!hasRunningTask && hasTasks && (
                  <span data-testid="delete-cascade-hint" style={{ color: "var(--color-warn-text)" }}>
                    · 删除将一并删除关联任务
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexShrink: 0, flexWrap: "wrap" }}>
              <button
                type="button"
                data-testid="enter-team-session"
                data-team-id={team.id}
                onClick={() => router.push(`/teams/${team.id}/session`)}
                className="team-btn-primary"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 36,
                  padding: "0 16px",
                  borderRadius: radius.md,
                  border: "1px solid transparent",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  cursor: "pointer",
                  boxShadow: "0 4px 12px color-mix(in srgb, var(--color-primary) 28%, transparent)",
                  fontFamily: fontFamily.body,
                  whiteSpace: "nowrap",
                }}
              >
                进入会话
                <Icon name="chevron-right" size={14} />
              </button>
              <button
                type="button"
                data-testid="delete-team-button"
                disabled={!deletable || deleteMutation.isPending}
                onClick={() => setDeleteConfirm(true)}
                title={hasRunningTask ? "删除团队（有执行中任务，将二次确认强制删除）" : "删除团队（含关联任务）"}
                className="team-ghost-danger"
                style={{
                  height: 36,
                  padding: "0 12px",
                  borderRadius: radius.md,
                  border: "1px solid transparent",
                  backgroundColor: "transparent",
                  color: !deletable ? neutral[300] : "var(--color-danger-text)",
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  cursor: !deletable ? "not-allowed" : "pointer",
                  fontFamily: fontFamily.body,
                  flexShrink: 0,
                }}
              >
                删除
              </button>
            </div>
          </div>

          {/* 配置区：统一三列（标签 / 控件 / 说明），去掉三条虚线造成的碎片感 */}
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div
              data-testid="reuse-section"
              className="team-setting-row"
              style={{
                display: "grid",
                gridTemplateColumns: "132px 200px minmax(0, 1fr)",
                alignItems: "center",
                gap: space.md,
                padding: `${space.md}px 0`,
                borderTop: `1px solid ${neutral[100]}`,
              }}
            >
              <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700], whiteSpace: "nowrap" }}>
                记忆开关
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <span
                  role="switch"
                  aria-checked={team.reuseSession}
                  data-testid="reuse-toggle"
                  tabIndex={0}
                  aria-label="会话复用（记忆开关）"
                  onClick={handleToggleReuse}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleToggleReuse();
                    }
                  }}
                  style={{
                    width: 36,
                    height: 20,
                    borderRadius: 10,
                    backgroundColor: team.reuseSession ? "var(--color-accent-text)" : neutral[300],
                    position: "relative",
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 2,
                      left: team.reuseSession ? 18 : 2,
                      width: 16,
                      height: 16,
                      borderRadius: "50%",
                      backgroundColor: "#FFF",
                      transition: "left .2s",
                      boxShadow: "0 1px 2px rgba(15,23,42,.18)",
                    }}
                  />
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  {team.reuseSession ? "已开启" : "已关闭"}
                </span>
              </div>
              <span data-testid="reuse-desc" style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.5, minWidth: 0 }}>
                {team.reuseSession ? "默认保留：会话跨任务延续，适合连续迭代" : "每任务新会话：历史隔离，适合强隔离场景"}
              </span>
            </div>

            <div
              data-testid="team-worker-section"
              className="team-setting-row"
              style={{
                display: "grid",
                gridTemplateColumns: "132px 200px minmax(0, 1fr)",
                alignItems: "center",
                gap: space.md,
                padding: `${space.md}px 0`,
                borderTop: `1px solid ${neutral[100]}`,
              }}
            >
              <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700], whiteSpace: "nowrap" }}>
                首选 Worker 节点
              </span>
              <select
                data-testid="team-worker-select"
                className="team-select"
                value={team.preferredWorkerId ?? ""}
                disabled={patchMutation.isPending}
                onChange={(e) => handleSetPreferredWorker(e.target.value)}
                aria-label="团队首选 Worker（未选则自动调度）"
                style={{
                  width: "100%",
                  height: 34,
                  padding: "0 10px",
                  fontFamily: fontFamily.body,
                  fontSize: fontSize.sm,
                  color: neutral[800],
                  backgroundColor: "var(--color-surface)",
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.md,
                  cursor: "pointer",
                  minWidth: 0,
                }}
              >
                <option value="">自动调度（默认）</option>
                {danglingWorkerId && <option value={danglingWorkerId}>{danglingWorkerId}</option>}
                {sortedWorkers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name ?? w.id} · {w.status !== "offline" ? "在线" : "离线"}
                  </option>
                ))}
              </select>
              <span
                data-testid="team-worker-hint"
                role={workerHint ? "status" : undefined}
                style={{
                  fontSize: fontSize.xs,
                  color: workerHint ? "var(--color-accent-text)" : neutral[500],
                  lineHeight: 1.5,
                  minWidth: 0,
                }}
              >
                {workerHint ??
                  "未选则自动调度到任意可用节点；成员可在会话页覆盖"}
              </span>
            </div>

            <div
              data-testid="team-mcp-identity-section"
              className="team-setting-row"
              style={{
                display: "grid",
                gridTemplateColumns: "132px 200px minmax(0, 1fr)",
                alignItems: "center",
                gap: space.md,
                padding: `${space.md}px 0 2px`,
                borderTop: `1px solid ${neutral[100]}`,
              }}
            >
              <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700], whiteSpace: "nowrap" }}>
                MCP 固定身份
              </span>
              <select
                data-testid="team-mcp-identity-select"
                className="team-select"
                value={team.mcpIdentityUserId ?? ""}
                disabled={patchMutation.isPending}
                onChange={(e) => handleSetMcpIdentity(e.target.value)}
                aria-label="团队 MCP 固定身份（无轮次时兜底）"
                style={{
                  width: "100%",
                  height: 34,
                  padding: "0 10px",
                  fontFamily: fontFamily.body,
                  fontSize: fontSize.sm,
                  color: neutral[800],
                  backgroundColor: "var(--color-surface)",
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.md,
                  cursor: "pointer",
                  minWidth: 0,
                }}
              >
                <option value="">不固定（按调用者解析）</option>
                {team.mcpIdentityUserId &&
                  !(usersQuery.data?.items ?? []).some((u) => u.id === team.mcpIdentityUserId) && (
                    <option value={team.mcpIdentityUserId}>{team.mcpIdentityUserId}</option>
                  )}
                {(usersQuery.data?.items ?? [])
                  .filter((u) => (team.userMembers ?? []).some((m) => m.userId === u.id))
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName || u.username}
                    </option>
                  ))}
              </select>
              <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.5, minWidth: 0 }}>
                仅在当前没有 running 轮次时兜底；固定后 MCP 调用使用该用户的 personal 凭证
              </span>
            </div>
          </div>
        </section>

        {actionError && (
          <div
            data-testid="team-action-error"
            role="alert"
            style={{
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              backgroundColor: "var(--color-danger-soft)",
              border: "1px solid color-mix(in srgb, var(--color-danger-text) 24%, transparent)",
              color: "var(--color-danger-text)",
              fontSize: fontSize.sm,
              ...baseFont,
            }}
          >
            {actionError}
          </div>
        )}

        {/* 当前任务：压缩为单行信息条，突出状态与任务标题 */}
        {(() => {
          const effectiveStatus: string | null = (team as { currentTaskStatus?: string | null }).currentTaskStatus ?? null;
          let badgeLabel = "执行中";
          let badgeStyle: CSSProperties = {
            color: "var(--color-accent-text)",
            backgroundColor: "var(--color-accent-soft)",
            border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
          };
          if (effectiveStatus === "pending") {
            badgeLabel = "待开始";
            badgeStyle = {
              color: "var(--color-accent-text)",
              backgroundColor: "var(--color-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
            };
          } else if (effectiveStatus === "in_progress") {
            badgeLabel = "进行中";
            badgeStyle = {
              color: "var(--color-accent-text)",
              backgroundColor: "var(--color-accent-soft)",
              border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
            };
          } else if (effectiveStatus === "blocked") {
            badgeLabel = "阻塞中";
            badgeStyle = {
              color: "var(--color-danger-text)",
              backgroundColor: "var(--color-danger-soft)",
              border: "1px solid color-mix(in srgb, var(--color-danger-text) 22%, transparent)",
            };
          } else if (effectiveStatus === "pending_review") {
            badgeLabel = "待验收";
            badgeStyle = {
              color: "var(--color-warn-text)",
              backgroundColor: "var(--color-warn-bg)",
              border: "1px solid var(--color-warn-border)",
            };
          } else if (team.currentTaskId) {
            badgeLabel = "执行中";
          }
          return (
            <section
              data-testid="current-task-card"
              style={{
                padding: `${space.md}px ${space.lg}px`,
                borderRadius: radius.lg,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
                display: "flex",
                alignItems: "center",
                gap: space.md,
                flexWrap: "wrap",
                ...baseFont,
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                  <span style={{ fontSize: fontSize.xs, fontWeight: 600, color: neutral[500], letterSpacing: ".02em" }}>
                    当前执行
                  </span>
                  <span
                    data-testid="current-task-status-badge"
                    data-status={team.currentTaskId ? effectiveStatus ?? "executing" : "idle"}
                    style={
                      team.currentTaskId
                        ? {
                            fontSize: fontSize.xs,
                            fontWeight: 600,
                            padding: "2px 8px",
                            borderRadius: radius.pill,
                            lineHeight: 1.4,
                            ...badgeStyle,
                          }
                        : {
                            fontSize: fontSize.xs,
                            fontWeight: 500,
                            padding: "2px 8px",
                            borderRadius: radius.pill,
                            lineHeight: 1.4,
                            color: neutral[500],
                            backgroundColor: neutral[100],
                            border: `1px solid ${neutral[200]}`,
                          }
                    }
                  >
                    {team.currentTaskId ? badgeLabel : "空闲"}
                  </span>
                </div>
                {team.currentTaskId ? (
                  <div
                    style={{
                      fontSize: fontSize.lg,
                      fontWeight: 600,
                      color: neutral[900],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {(team as { currentTaskTitle?: string | null }).currentTaskTitle ?? "任务"}
                  </div>
                ) : (
                  <div data-testid="no-current-task" style={{ fontSize: fontSize.md, color: neutral[500] }}>
                    暂无进行中任务（空闲）
                  </div>
                )}
              </div>
              {team.currentTaskId && (
                <button
                  type="button"
                  data-testid="goto-current-task"
                  onClick={() => router.push(`/teams/${id}/session`)}
                  className="team-btn-secondary"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    height: 32,
                    padding: "0 12px",
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: "var(--color-accent-text)",
                    fontSize: fontSize.xs,
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                    whiteSpace: "nowrap",
                  }}
                >
                  进入会话
                  <Icon name="chevron-right" size={13} />
                </button>
              )}
            </section>
          );
        })()}

        {/* 成员管理 */}
        <section
          style={{
            display: "flex",
            flexDirection: "column",
            gap: space.md,
            padding: `${space.lg}px ${space.xl}px`,
            borderRadius: radius.lg,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[200]}`,
            boxShadow: shadow.sm,
            ...baseFont,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <SectionTitle>团队成员</SectionTitle>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                height: 20,
                padding: "0 7px",
                borderRadius: radius.pill,
                backgroundColor: neutral[100],
                border: `1px solid ${neutral[200]}`,
                fontSize: fontSize.xs,
                color: neutral[500],
              }}
            >
              {team.members.length} 位
            </span>
            {team.mainAgentMemberId && (
              <span
                data-testid="main-agent-indicator"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  height: 22,
                  padding: "0 9px",
                  borderRadius: radius.pill,
                  fontSize: fontSize.xs,
                  color: "var(--color-warn-text)",
                  backgroundColor: "var(--color-warn-bg)",
                  border: "1px solid var(--color-warn-border)",
                  fontWeight: 600,
                }}
              >
                ★ 主 Agent：
                {team.members.find((m) => m.id === team.mainAgentMemberId)?.member?.name ??
                  team.members.find((m) => m.id === team.mainAgentMemberId)?.alias ??
                  team.mainAgentMemberId}
              </span>
            )}
            <span style={{ flex: 1 }} />
            <button
              type="button"
              data-testid="add-member-toggle"
              onClick={() => {
                setShowAddMember((v) => !v);
                setActionError(null);
              }}
              className="team-btn-subtle"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                height: 34,
                padding: "0 14px",
                borderRadius: radius.md,
                border: `1px solid ${showAddMember ? neutral[200] : "color-mix(in srgb, var(--color-primary) 28%, transparent)"}`,
                backgroundColor: showAddMember ? neutral[100] : "var(--color-accent-soft)",
                color: showAddMember ? neutral[600] : "var(--color-accent-text)",
                fontSize: fontSize.sm,
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              {showAddMember ? "取消添加" : "＋ 添加成员"}
            </button>
          </div>

          {showAddMember && (
            <div
              data-testid="add-member-panel"
              style={{
                padding: `${space.md}px 0`,
                borderRadius: 0,
                backgroundColor: "transparent",
                borderTop: `1px solid ${neutral[100]}`,
                borderBottom: `1px solid ${neutral[100]}`,
                boxShadow: "none",
                display: "flex",
                flexDirection: "column",
                gap: space.md,
                ...baseFont,
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: space.sm, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[900] }}>添加成员</div>
                  <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 3 }}>
                    从成员库选择已有成员，或按岗位新建一个临时成员实例。
                  </div>
                </div>
                <span style={{ flex: 1 }} />
                <div
                  style={{
                    display: "flex",
                    gap: 3,
                    padding: 3,
                    borderRadius: radius.md,
                    backgroundColor: neutral[100],
                    border: `1px solid ${neutral[200]}`,
                  }}
                >
                  {(["members", "roles"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      data-testid={`add-member-mode-${m}`}
                      onClick={() => {
                        setAddMode(m);
                        setActionError(null);
                      }}
                      style={{
                        height: 26,
                        padding: "0 10px",
                        border: "none",
                        borderRadius: radius.sm,
                        cursor: "pointer",
                        fontFamily: fontFamily.body,
                        fontSize: fontSize.xs,
                        fontWeight: 600,
                        backgroundColor: addMode === m ? "var(--color-surface)" : "transparent",
                        color: addMode === m ? "var(--color-accent-text)" : neutral[500],
                        boxShadow: addMode === m ? shadow.sm : undefined,
                      }}
                    >
                      {m === "members" ? "从成员库选择" : "按岗位新建"}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: space.md }}>
                {addMode === "members" ? (
                  <label style={{ gridColumn: "1 / -1", display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>选择成员</span>
                    <select
                      data-testid="add-member-select"
                      className="team-select"
                      value={selectedMemberId}
                      onChange={(e) => setSelectedMemberId(e.target.value)}
                      style={{
                        width: "100%",
                        height: 34,
                        padding: "0 10px",
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        backgroundColor: "var(--color-surface)",
                        fontSize: fontSize.sm,
                        color: neutral[800],
                        fontFamily: fontFamily.body,
                      }}
                    >
                      <option value="">{addMembersQuery.isPending ? "成员加载中…" : "请选择成员"}</option>
                      {addMemberOptions
                        .filter((m: MemberDto) => !usedMemberIds.has(m.id))
                        .map((m: MemberDto) => (
                          <option key={m.id} value={m.id}>
                            {m.name} · {m.role?.name ?? "成员"} · 已在 {m.groupCount} 个群
                          </option>
                        ))}
                    </select>
                    <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                      成员已在群内的会自动过滤；
                      <a
                        href="/members?new=1"
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "var(--color-accent-text)", textDecoration: "none" }}
                      >
                        去成员库新建 →
                      </a>
                    </span>
                  </label>
                ) : (
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>选择岗位</span>
                    <select
                      data-testid="add-member-role-select"
                      className="team-select"
                      value={selectedRoleId}
                      onChange={(e) => setSelectedRoleId(e.target.value)}
                      style={{
                        width: "100%",
                        height: 34,
                        padding: "0 10px",
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        backgroundColor: "var(--color-surface)",
                        fontSize: fontSize.sm,
                        color: neutral[800],
                        fontFamily: fontFamily.body,
                      }}
                    >
                      <option value="">请选择岗位</option>
                      {roleItems.map((r) => (
                        <option key={r.id} value={r.id}>
                          {roleLabelOf(r)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>群内别名（可选）</span>
                  <input
                    data-testid="add-member-alias"
                    className="team-input"
                    value={addAlias}
                    onChange={(e) => setAddAlias(e.target.value)}
                    placeholder="默认使用成员名 / 岗位名-seq"
                    style={{
                      height: 34,
                      padding: "0 10px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      fontSize: fontSize.sm,
                      color: neutral[800],
                      fontFamily: fontFamily.body,
                    }}
                  />
                </label>
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    gridColumn: addMode === "roles" ? "1 / -1" : undefined,
                  }}
                >
                  <span style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}>团队工作目录（可选）</span>
                  <input
                    data-testid="add-member-workdir"
                    className="team-input"
                    value={addWorkDir}
                    onChange={(e) => setAddWorkDir(e.target.value)}
                    placeholder="/data/vteam-worker/…"
                    style={{
                      height: 34,
                      padding: "0 10px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: neutral[50],
                      fontSize: fontSize.sm,
                      color: neutral[600],
                      fontFamily: fontFamily.mono,
                    }}
                  />
                </label>
              </div>

              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  borderTop: `1px solid ${neutral[100]}`,
                  paddingTop: space.md,
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  {addMode === "members"
                    ? "从成员库选择：复用平台成员配置；群内别名/工作目录可单独覆盖。"
                    : "按岗位新建：创建新的成员实例（旧兼容形状）。"}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  onClick={() => {
                    setShowAddMember(false);
                    setActionError(null);
                  }}
                  className="team-btn-secondary"
                  style={{
                    height: 34,
                    padding: "0 14px",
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
                  data-testid="add-member-confirm"
                  disabled={addMutation.isPending}
                  onClick={handleAddMember}
                  className="team-btn-primary"
                  style={{
                    height: 34,
                    padding: "0 16px",
                    borderRadius: radius.md,
                    border: "none",
                    backgroundColor: "var(--color-primary)",
                    color: "#FFF",
                    fontSize: fontSize.sm,
                    fontWeight: 600,
                    cursor: addMutation.isPending ? "default" : "pointer",
                    opacity: addMutation.isPending ? 0.6 : 1,
                    fontFamily: fontFamily.body,
                  }}
                >
                  {addMutation.isPending ? "添加中…" : "确认添加"}
                </button>
              </div>
            </div>
          )}

          {team.members.length === 0 ? (
            <div
              data-testid="members-empty"
              style={{
                padding: `${space.xl}px`,
                borderRadius: 0,
                backgroundColor: "transparent",
                borderTop: `1px solid ${neutral[100]}`,
                borderBottom: `1px solid ${neutral[100]}`,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: space.sm,
                textAlign: "center",
              }}
            >
              <span
                aria-hidden
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: radius.lg,
                  backgroundColor: "color-mix(in srgb, var(--color-primary) 7%, var(--color-surface))",
                  border: "1px solid color-mix(in srgb, var(--color-primary) 16%, transparent)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--color-accent-text)",
                }}
              >
                <Icon name="teams" size={22} strokeWidth={1.5} />
              </span>
              <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[800] }}>还没有团队成员</span>
              <span style={{ fontSize: fontSize.md, color: neutral[500], lineHeight: 1.6 }}>
                点击右上角「＋ 添加成员」，从成员库选择或按岗位新建
              </span>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 0, borderTop: `1px solid ${neutral[100]}` }}>
              {team.members.map((m) => (
                <MemberRow
                  key={m.id}
                  member={m}
                  roleKey={toAvatarRole(roleKeyById.get(m.roleId ?? "") ?? m.agent?.role ?? null)}
                  isMain={team.mainAgentMemberId === m.id}
                  onSave={(payload) => {
                    setActionError(null);
                    updateMemberMutation.mutate(
                      { memberId: m.id, payload },
                      {
                        onSuccess: () => queryClient.invalidateQueries({ queryKey: ["team", id] }),
                        onError: (err) => setActionError(isApiError(err) ? err.message : "更新失败"),
                      },
                    );
                  }}
                  onRemove={() => {
                    setActionError(null);
                    setRemoveConfirm(m);
                  }}
                  onSetMain={() => handleSetMainAgent(m.id)}
                />
              ))}
            </div>
          )}
        </section>

        {/* 用户成员（独立于 Agent 成员区） */}
        <UserMembersSection teamId={team.id} members={team.userMembers ?? []} />

        <ConfirmDialog
          open={deleteConfirm}
          testid="team-delete-confirm"
          title="删除团队"
          description={(() => {
            const taskNames: string[] = [];
            if (team.currentTaskId) taskNames.push(team.currentTaskTitle ?? team.currentTaskId);
            const taskPart =
              taskNames.length > 0
                ? `以下 ${taskNames.length} 个关联任务将一并删除：${taskNames.slice(0, 5).join("、")}${taskNames.length > 5 ? "…" : ""}。`
                : "无关联任务。";
            return `确认删除团队「${team.name}」？${taskPart}此操作不可恢复。`;
          })()}
          confirmLabel="删除"
          submitting={deleteMutation.isPending}
          onConfirm={() => deleteMutation.mutate(false)}
          onClose={() => setDeleteConfirm(false)}
        />

        <ConfirmDialog
          open={forceDeleteConfirm}
          testid="team-force-delete-confirm"
          title="团队有执行中的任务"
          description={(() => {
            const taskName = team.currentTaskTitle ?? team.currentTaskId ?? "未知任务";
            return `团队「${team.name}」有正在执行的任务「${taskName}」。强制删除会连同该任务一起删除，正在执行的 Agent 输出将丢失且无法恢复。确认强制删除？`;
          })()}
          confirmLabel="强制删除"
          pendingLabel="删除中…"
          submitting={deleteMutation.isPending}
          onConfirm={() => deleteMutation.mutate(true)}
          onClose={() => setForceDeleteConfirm(false)}
        />

        <ConfirmDialog
          open={!!removeConfirm}
          testid="confirm-remove-member"
          title="移除成员"
          description={`确认将「${removeConfirm?.alias ?? removeConfirm?.agent?.name ?? removeConfirm?.member?.name ?? "该成员"}」移出团队？该成员的会话/任务历史会保留，但不再归属该成员。`}
          confirmLabel="确认移除"
          submitting={removeMemberMutation.isPending}
          onConfirm={async () => {
            if (!removeConfirm) return;
            try {
              await removeMemberMutation.mutateAsync(removeConfirm.id);
              setRemoveConfirm(null);
              queryClient.invalidateQueries({ queryKey: ["team", id] });
            } catch (err) {
              setActionError(isApiError(err) ? err.message : "移除失败");
              setRemoveConfirm(null);
            }
          }}
          onClose={() => setRemoveConfirm(null)}
        />
      </div>
    </div>
  );
}
