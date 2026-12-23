"use client";

import { Icon } from "@/src/components/ui/icon";

/**
 * 工作空间管理页（M3，按现有页面设计语言重做）。
 *
 * 结构对齐 teams/agents/system 等资源页：PageWindow + 分区卡片
 * （surface / neutral[200] 边框 / shadow.sm / radius.lg / 主色 var(--color-primary)）。
 *
 * 能力：
 * - 我的工作空间列表（当前空间高亮、角色/平台只读徽章、切换/管理员只读查看）
 * - 创建空间
 * - 当前空间成员管理（owner/admin 可邀请/移除）
 * - 平台管理员：资源空间迁移（发布共享到系统空间 / 回收）+ 迁移审计
 */
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { useAuthStore } from "@/lib/stores/authStore";
import { isPlatformAdmin } from "@/lib/permissions";
import { Badge, Button, ConfirmDialog, EmptyState, Input, PageWindow, Toast } from "@/src/components/ui";
import {
  neutral,
  radius,
  space,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

interface WorkspaceRow {
  id: string;
  name: string;
  isSystem: boolean;
  status: string;
  role: string;
  ownerUserId: string | null;
  createdAt: string;
}

interface MemberRow {
  userId: string;
  role: string;
  joinedAt: string;
  user: { id: string; username: string; displayName: string; enabled: boolean };
}

interface UserOptionRow {
  id: string;
  username: string;
  displayName: string;
  enabled: boolean;
}

interface AdminWorkspaceRow {
  id: string;
  name: string;
  isSystem: boolean;
  status: string;
  ownerUserId: string | null;
  ownerDisplayName?: string | null;
  ownerUsername?: string | null;
  role?: string;
  createdAt: string;
  memberCount: number;
}

interface RelocationCandidate {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
}

interface RelocationRow {
  id: string;
  resourceType: string;
  resourceId: string;
  resourceName?: string | null;
  fromWorkspaceId: string;
  fromWorkspaceName?: string | null;
  toWorkspaceId: string;
  toWorkspaceName?: string | null;
  reason: string | null;
  actorUserId: string;
  createdAt: string;
}

const ROLE_LABEL: Record<string, string> = {
  owner: "空间所有者",
  admin: "空间管理员",
  member: "空间成员",
};

const RELOCATABLE_LABELS: Record<string, string> = {
  agent: "Agent",
  agent_role: "岗位角色",
  skill: "技能",
  tool: "工具",
  execution_policy: "执行策略",
  model: "模型目录",
  model_credential: "模型凭据",
  mcp_server: "MCP Server",
  git_repo: "Git 仓库",
  git_credential: "Git 凭据",
  worker: "Worker 节点",
};

const RELOCATABLE_TYPES = [
  "agent",
  "agent_role",
  "skill",
  "tool",
  "execution_policy",
  "model",
  "model_credential",
  "mcp_server",
  "git_repo",
  "git_credential",
  "worker",
];

/* ----------------------------- 视觉常量（对齐现有页） ----------------------------- */

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const cardStyle: CSSProperties = {
  padding: `${space.lg + space.xs}px ${space.xl}px`,
  borderRadius: radius.lg,
  backgroundColor: "var(--color-surface)",
  border: `1px solid ${neutral[200]}`,
  boxShadow: shadow.sm,
  display: "flex",
  flexDirection: "column",
  gap: space.md,
  ...baseFont,
};

const sectionTitle: CSSProperties = {
  fontSize: 16,
  fontWeight: 600,
  color: neutral[900],
  margin: 0,
  letterSpacing: "-.01em",
  ...baseFont,
};

const sectionDesc: CSSProperties = {
  fontSize: fontSize.md,
  color: neutral[500],
  margin: 0,
  lineHeight: 1.6,
};

const inputStyle: CSSProperties = {
  height: 34,
  padding: "0 10px",
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
  fontSize: fontSize.sm,
  fontFamily: fontFamily.body,
  minWidth: 0,
  boxSizing: "border-box",
};

const selectStyle: CSSProperties = {
  ...inputStyle,
  cursor: "pointer",
};

const fieldLabel: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: fontSize.xs,
  fontWeight: 500,
  color: neutral[500],
  minWidth: 0,
};

const wsCss = `
.ws-row { transition: background-color .15s ease; }
.ws-row:hover { background-color: var(--color-neutral-50); }
.ws-list-row { transition: background-color .15s ease; }
.ws-list-row:hover { background-color: var(--color-neutral-50); }
.ws-select { transition: border-color .15s ease, box-shadow .15s ease; }
.ws-select:hover { border-color: var(--color-neutral-300); }
.ws-select:focus {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent);
}
.wsx-layout { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 24px; align-items: start; }
.wsx-rail-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border-radius: 14px;
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  box-shadow: 0 1px 2px rgba(15,23,42,.05), 0 1px 3px rgba(15,23,42,.08);
  position: sticky;
  top: 0;
  min-width: 0;
}
.wsx-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px 24px;
  border-radius: 14px;
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  box-shadow: 0 1px 2px rgba(15,23,42,.05), 0 1px 3px rgba(15,23,42,.08);
  min-width: 0;
}
.wsx-nav-item { transition: background-color .15s ease; }
.wsx-nav-item:hover { background-color: var(--color-neutral-100); }
.wsx-switch-btn { transition: color .15s ease, background-color .15s ease; border-radius: 6px; }
.wsx-switch-btn:hover:not(:disabled) { background-color: color-mix(in srgb, var(--color-primary) 10%, transparent); }
.wsx-row { transition: background-color .15s ease; }
.wsx-row:hover { background-color: var(--color-neutral-50); }
.wsx-danger-ghost { transition: color .15s ease, background-color .15s ease; }
.wsx-danger-ghost:hover:not(:disabled) { color: var(--color-danger-text); background-color: var(--color-danger-soft); }
@media (max-width: 960px) {
  .wsx-layout { grid-template-columns: 1fr !important; }
  .wsx-rail-panel { position: static !important; }
}
@media (max-width: 920px) {
  .ws-reloc-grid { grid-template-columns: 1fr 1fr !important; }
}
`;

const muted: CSSProperties = {
  fontSize: fontSize.sm,
  color: neutral[500],
  ...baseFont,
};

const mono: CSSProperties = {
  fontFamily:
    "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontSize: fontSize.xs,
  color: neutral[500],
};

/** 空间首字图标（渐变方块，与团队/成员头像风格一致）。 */
function WorkspaceAvatar({ name, system, size = 36 }: { name: string; system: boolean; size?: number }) {
  return (
    <div
      aria-hidden
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: size >= 36 ? radius.md : radius.sm,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: size >= 36 ? fontSize.md : fontSize.sm,
        fontWeight: 700,
        color: "#FFFFFF",
        backgroundColor: system ? "var(--color-neutral-500)" : "var(--color-primary)",
        ...baseFont,
      }}
    >
      {(name || "空").slice(0, 1)}
    </div>
  );
}

/* ---------------------------------- 页面 ---------------------------------- */

export default function WorkspacesPage() {
  const user = useAuthStore((s) => s.user);
  const switchWorkspace = useAuthStore((s) => s.switchWorkspace);
  const viewWorkspace = useAuthStore((s) => s.viewWorkspace);
  const setViewWorkspace = useAuthStore((s) => s.setViewWorkspace);
  const queryClient = useQueryClient();
  const router = useRouter();
  const admin = isPlatformAdmin(user?.permissions);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [inviteUserId, setInviteUserId] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{ userId: string; name: string } | null>(null);
  // 操作反馈：固定右下角浮层（跨卡片操作也能立刻看到）
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [showAllSpaces, setShowAllSpaces] = useState(false);
  // 全部空间（管理员）搜索 + 分页
  const [allSpaceQuery, setAllSpaceQuery] = useState("");
  const [allSpaceLimit, setAllSpaceLimit] = useState(20);
  // 管理员迁移表单
  const [relocType, setRelocType] = useState("agent");
  const [relocId, setRelocId] = useState("");
  const [relocTarget, setRelocTarget] = useState("");
  const [relocReason, setRelocReason] = useState("");

  // 当前资源类型下可迁移的资源候选（名称 + 所属空间，避免手输内部 id）
  const relocCandidatesQuery = useQuery({
    queryKey: ["workspace-relocation-candidates", relocType],
    queryFn: async () => {
      const data = await api.get<
        RelocationCandidate[] | { items: RelocationCandidate[] }
      >("/workspaces/relocation-candidates", {
        query: { type: relocType },
      });
      return Array.isArray(data) ? data : (data.items ?? []);
    },
    enabled: admin,
    staleTime: 30_000,
  });
  const relocCandidates = relocCandidatesQuery.data ?? [];
  const selectedRelocCandidate = relocCandidates.find((c) => c.id === relocId) ?? null;
  const relocSameWorkspace =
    !!selectedRelocCandidate && relocTarget === selectedRelocCandidate.workspaceId;

  const workspacesQuery = useQuery({
    queryKey: ["workspaces"],
    queryFn: () => api.get<WorkspaceRow[]>("/workspaces"),
  });
  const workspaces = useMemo(() => workspacesQuery.data ?? [], [workspacesQuery.data]);
  const currentId = user?.currentWorkspaceId ?? null;
  const selected =
    workspaces.find((w) => w.id === (selectedId ?? currentId)) ?? workspaces[0];

  const membersQuery = useQuery({
    queryKey: ["workspace-members", selected?.id],
    queryFn: () => api.get<MemberRow[]>(`/workspaces/${selected?.id}/members`),
    enabled: !!selected && !selected.isSystem,
  });

  const allWorkspacesQuery = useQuery({
    queryKey: ["workspaces-all"],
    queryFn: () => api.get<AdminWorkspaceRow[]>("/workspaces/all"),
    enabled: admin,
  });

  const relocationsQuery = useQuery({
    queryKey: ["workspace-relocations"],
    queryFn: () => api.get<RelocationRow[]>("/workspaces/relocations?limit=20"),
    enabled: admin,
  });

  const switchable = useMemo(
    () => (workspacesQuery.data ?? []).filter((w) => !w.isSystem),
    [workspacesQuery.data],
  );
  const canManage =
    !!selected &&
    !selected.isSystem &&
    ["owner", "admin"].includes(selected.role ?? "");

  // 邀请成员的候选用户：全平台未加入该空间的启用用户（owner/admin 可查）
  const usersQuery = useQuery({
    queryKey: ["workspace-invite-candidates", selected?.id],
    queryFn: async () => {
      const data = await api.get<
        UserOptionRow[] | { items: UserOptionRow[] }
      >(`/workspaces/${selected?.id}/invite-candidates`);
      return Array.isArray(data) ? data : (data.items ?? []);
    },
    enabled: canManage && !!selected,
    staleTime: 30_000,
  });

  // toast 4s 自动消失
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) setToast({ ok: true, text: ok });
    } catch (err) {
      setToast({
        ok: false,
        text: err instanceof Error ? err.message : "操作失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSwitch = (workspaceId: string) =>
    run(async () => {
      await switchWorkspace(workspaceId);
      queryClient.clear();
      router.refresh();
    }, "已切换工作空间");

  const handleCreate = () =>
    run(async () => {
      const created = await api.post<{ id: string; name: string }>(
        "/workspaces",
        { name: newName.trim() },
      );
      setNewName("");
      setShowAllSpaces(true);
      // 创建后直接进入新空间（就像新建文档后打开它）：token 重签 + 缓存清空，
      // 避免「服务端 lastWorkspace 已变、前端请求头还是旧空间」的错位。
      await switchWorkspace(created.id);
      queryClient.clear();
      router.refresh();
    }, "空间已创建，已切换到新空间");

  const handleInvite = () =>
    run(async () => {
      await api.post(`/workspaces/${selected?.id}/members`, {
        userId: inviteUserId.trim(),
        role: inviteRole,
      });
      setInviteUserId("");
      await queryClient.invalidateQueries({
        queryKey: ["workspace-members", selected?.id],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-invite-candidates", selected?.id],
      });
      setInviteUserId("");
    }, "成员已加入");

  const handleRemove = (userId: string) =>
    run(async () => {
      await api.delete(`/workspaces/${selected?.id}/members/${userId}`);
      await queryClient.invalidateQueries({
        queryKey: ["workspace-members", selected?.id],
      });
    }, "成员已移除");

  const handleRelocate = () =>
    run(async () => {
      await api.post("/workspaces/relocations", {
        resourceType: relocType,
        resourceId: relocId.trim(),
        targetWorkspaceId: relocTarget.trim(),
        reason: relocReason.trim() || undefined,
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-relocations"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-relocation-candidates"],
      });
      setRelocId("");
      setRelocTarget("");
    }, "资源已迁移（已写审计）");

  const allSpaces = useMemo(
    () => allWorkspacesQuery.data ?? [],
    [allWorkspacesQuery.data],
  );
  const filteredAllSpaces = useMemo(() => {
    const q = allSpaceQuery.trim().toLowerCase();
    if (!q) return allSpaces;
    return allSpaces.filter(
      (w) =>
        w.name.toLowerCase().includes(q) ||
        (w.ownerDisplayName ?? "").toLowerCase().includes(q) ||
        (w.ownerUsername ?? "").toLowerCase().includes(q),
    );
  }, [allSpaces, allSpaceQuery]);
  const visibleAllSpaces = filteredAllSpaces.slice(0, allSpaceLimit);
  const readOnlyView = !!viewWorkspace;
  const memberUserIds = useMemo(
    () => new Set((membersQuery.data ?? []).map((m) => m.userId)),
    [membersQuery.data],
  );
  const invitableUsers = (usersQuery.data ?? []).filter(
    (u) => u.enabled && !memberUserIds.has(u.id),
  );

  const systemWorkspace = workspaces.find((w) => w.isSystem);
  // 当前空间置顶 → 系统空间 → 其余（按名称）；默认折叠，避免空间多时把成员/迁移区推到很下面
  const sortedSpaces = useMemo(() => {
    const rank = (w: WorkspaceRow) =>
      w.id === currentId ? 0 : w.isSystem ? 1 : 2;
    return [...workspaces].sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.name.localeCompare(b.name, "zh-Hans-CN"),
    );
  }, [workspaces, currentId]);
  const visibleSpaces = showAllSpaces
    ? sortedSpaces
    : sortedSpaces.slice(0, 6);
  const currentSpace = workspaces.find((w) => w.id === currentId) ?? null;

  return (
    <PageWindow testId="workspaces-page" maxWidth={1160} gap={space.lg}>
      <style>{wsCss}</style>
      <div className="wsx-layout">
        {/* ───────────── 左栏：空间导航 + 新建 ───────────── */}
        <aside className="wsx-rail-panel">
          <div style={{ display: "flex", alignItems: "center", gap: space.sm, justifyContent: "space-between" }}>
            <h2 style={{ ...sectionTitle, fontSize: 15 }}>我的工作空间</h2>
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{workspaces.length} 个</span>
          </div>

          {currentSpace ? (
            <div
              data-testid="workspace-current-summary"
              style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6, marginTop: -4 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span>当前使用</span>
                <span style={{ color: neutral[800], fontWeight: 500 }}>{currentSpace.name}</span>
                {!currentSpace.isSystem ? (
                  <span>· {ROLE_LABEL[currentSpace.role] ?? currentSpace.role}</span>
                ) : null}
              </div>
              {viewWorkspace ? (
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 3 }}>
                  <Badge tone="warning">只读查看：{viewWorkspace.name}</Badge>
                  <span style={{ color: "var(--color-warn-text)" }}>写操作已禁用</span>
                </div>
              ) : null}
            </div>
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <Input
              testid="workspace-create-name"
              value={newName}
              disabled={readOnlyView}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newName.trim() && !busy) handleCreate();
              }}
              placeholder={readOnlyView ? "只读视图下不可创建空间" : "新空间名称"}
              style={{ width: "100%", height: 34 }}
            />
            <Button
              variant="subtle"
              block
              testid="workspace-create-submit"
              disabled={busy || !newName.trim() || readOnlyView}
              title={readOnlyView ? `只读视图（${viewWorkspace?.name}）下不可创建空间` : undefined}
              onClick={handleCreate}
              style={{ height: 34 }}
            >
              ＋ 创建空间
            </Button>
          </div>

          {workspacesQuery.isLoading ? (
            <p style={{ ...muted, margin: 0 }}>加载中…</p>
          ) : workspaces.length === 0 ? (
            <EmptyState
              title="还没有工作空间"
              description="创建第一个工作空间后，即可在其中组织团队、成员与模型。"
              icon={<Icon name="workspaces" size={24} strokeWidth={1.5} />}
              action={
                <Button
                  variant="subtle"
                  size="sm"
                  onClick={() => {
                    const el = document.querySelector<HTMLInputElement>('[data-testid="workspace-create-name"]');
                    el?.scrollIntoView({ block: "center", behavior: "smooth" });
                    el?.focus();
                  }}
                >
                  填写空间名称
                </Button>
              }
            />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 2, marginLeft: -6, marginRight: -6 }}>
              {visibleSpaces.map((w) => {
                const isCurrent = w.id === currentId;
                const isSelected = w.id === selected?.id;
                return (
                  <div
                    key={w.id}
                    data-testid={`workspace-row-${w.id}`}
                    title={w.isSystem ? "平台空间（只读）" : undefined}
                    onClick={() => setSelectedId(w.id)}
                    className="wsx-nav-item"
                    style={{
                      position: "relative",
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      padding: "8px 10px",
                      borderRadius: radius.md,
                      cursor: "pointer",
                      backgroundColor: isSelected
                        ? "color-mix(in srgb, var(--color-primary) 8%, transparent)"
                        : "transparent",
                      boxShadow: isCurrent ? "inset 2px 0 0 0 var(--color-primary)" : undefined,
                    }}
                  >
                    <WorkspaceAvatar name={w.name} system={w.isSystem} size={28} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span
                          style={{
                            fontSize: fontSize.md,
                            fontWeight: 600,
                            color: neutral[800],
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {w.name}
                        </span>
                        {isCurrent ? (
                          <span style={{ fontSize: fontSize.xs, color: "var(--color-accent-text)", fontWeight: 600, flexShrink: 0 }}>
                            当前空间
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                        {w.isSystem ? "平台只读" : (ROLE_LABEL[w.role] ?? w.role)}
                      </div>
                    </div>
                    {!w.isSystem && !isCurrent ? (
                      <button
                        type="button"
                        data-testid={`workspace-switch-${w.id}`}
                        aria-label="切换到该空间"
                        title="切换到该空间"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSwitch(w.id);
                        }}
                        className="wsx-switch-btn"
                        style={{
                          flexShrink: 0,
                          border: "none",
                          background: "transparent",
                          color: "var(--color-accent-text)",
                          fontSize: fontSize.xs,
                          fontWeight: 600,
                          padding: "4px 5px",
                          cursor: busy ? "default" : "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        切换
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {sortedSpaces.length > 6 ? (
                <button
                  type="button"
                  data-testid="workspace-toggle-all"
                  onClick={() => setShowAllSpaces((v) => !v)}
                  style={{
                    alignSelf: "flex-start",
                    border: "none",
                    background: "transparent",
                    color: "var(--color-accent-text)",
                    fontSize: fontSize.xs,
                    fontWeight: 600,
                    cursor: "pointer",
                    padding: "6px 10px",
                    fontFamily: fontFamily.body,
                  }}
                >
                  {showAllSpaces ? "收起" : `展开全部（共 ${sortedSpaces.length} 个空间）`}
                </button>
              ) : null}
            </div>
          )}
        </aside>

        {/* ───────────── 右栏：当前选中空间 + 管理 ───────────── */}
        <div style={{ display: "flex", flexDirection: "column", gap: space.xl, minWidth: 0 }}>
          {selected ? (
            <section
              data-testid={selected.isSystem ? "workspace-system-detail" : "workspace-members"}
              className="wsx-panel"
            >
              <div style={{ display: "flex", alignItems: "center", gap: space.md, minWidth: 0 }}>
                <WorkspaceAvatar name={selected.name} system={selected.isSystem} size={36} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                    <h2 style={{ fontSize: 20, fontWeight: 600, color: neutral[900], margin: 0, letterSpacing: "-.015em", ...baseFont }}>
                      {selected.name}
                    </h2>
                    {selected.id === currentId ? <Badge tone="brand">当前空间</Badge> : null}
                    {selected.isSystem ? (
                      <Badge tone="warning">平台只读</Badge>
                    ) : (
                      <Badge>{ROLE_LABEL[selected.role] ?? selected.role}</Badge>
                    )}
                    {viewWorkspace?.id === selected.id ? <Badge tone="warning">只读查看中</Badge> : null}
                  </div>
                  <div style={{ marginTop: 4, fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                    {selected.isSystem
                      ? "平台共享空间：内置 Agent 模板、技能、工具与模型目录对所有空间只读可见，成员由平台管理员维护。"
                      : "空间内成员共享该空间的团队、任务与产出物；owner / admin 可邀请或移除成员。"}
                  </div>
                </div>
              </div>

              {!selected.isSystem ? (
                <>
                  {canManage ? (
                    <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap", padding: `${space.xs}px 0` }}>
                      <span style={{ fontSize: fontSize.xs, fontWeight: 600, color: neutral[500], whiteSpace: "nowrap" }}>
                        邀请成员
                      </span>
                      <select
                        data-testid="workspace-invite-userid"
                        className="ws-select"
                        style={{ ...selectStyle, flex: "1 1 200px", maxWidth: 280 }}
                        value={inviteUserId}
                        disabled={readOnlyView || usersQuery.isLoading}
                        onChange={(e) => setInviteUserId(e.target.value)}
                      >
                        <option value="">
                          {usersQuery.isLoading
                            ? "加载用户…"
                            : usersQuery.isError
                              ? "用户列表加载失败"
                              : invitableUsers.length === 0
                                ? "本空间没有可邀请的用户"
                                : "选择用户…"}
                        </option>
                        {invitableUsers.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.displayName || u.username}（{u.username}）
                          </option>
                        ))}
                      </select>
                      <select
                        data-testid="workspace-invite-role"
                        className="ws-select"
                        style={{ ...selectStyle, width: 110 }}
                        disabled={readOnlyView}
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value)}
                      >
                        <option value="member">member</option>
                        <option value="admin">admin</option>
                      </select>
                      <Button
                        variant="primary"
                        size="sm"
                        testid="workspace-invite-submit"
                        disabled={busy || !inviteUserId.trim() || readOnlyView}
                        title={readOnlyView ? "只读视图下不可写" : undefined}
                        onClick={handleInvite}
                        style={{ height: 34, padding: "0 16px" }}
                      >
                        邀请
                      </Button>
                    </div>
                  ) : null}

                  {membersQuery.isLoading ? <p style={{ ...muted, margin: 0 }}>加载成员…</p> : null}
                  {(membersQuery.data ?? []).length === 0 && !membersQuery.isLoading ? (
                    <EmptyState
                      title="还没有成员"
                      description="邀请同事加入该空间后，即可协作处理团队与任务。"
                      icon={<Icon name="workspaces" size={24} strokeWidth={1.5} />}
                      action={
                        <Button
                          variant="subtle"
                          size="sm"
                          onClick={() => {
                            const el = document.querySelector<HTMLSelectElement>('[data-testid="workspace-invite-userid"]');
                            el?.scrollIntoView({ block: "center", behavior: "smooth" });
                            el?.focus();
                          }}
                        >
                          选择用户并邀请
                        </Button>
                      }
                    />
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", borderTop: `1px solid ${neutral[200]}` }}>
                      {(membersQuery.data ?? []).map((m) => (
                        <div
                          key={m.userId}
                          data-testid={`workspace-member-${m.userId}`}
                          className="wsx-row"
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: space.md,
                            padding: `${space.sm + 2}px 4px`,
                            borderBottom: `1px solid ${neutral[100]}`,
                            flexWrap: "wrap",
                          }}
                        >
                          <div
                            aria-hidden
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: radius.pill,
                              backgroundColor: neutral[100],
                              color: neutral[600],
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              fontSize: fontSize.xs,
                              fontWeight: 600,
                              flexShrink: 0,
                              ...baseFont,
                            }}
                          >
                            {(m.user.displayName || m.user.username || "?").slice(0, 1)}
                          </div>
                          <div style={{ display: "flex", alignItems: "baseline", gap: 6, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
                            <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800], ...baseFont }}>
                              {m.user.displayName}
                            </span>
                            <span style={{ fontSize: fontSize.xs, color: neutral[500], ...baseFont }}>
                              @{m.user.username}
                            </span>
                          </div>
                          <Badge tone={m.role === "owner" ? "brand" : "neutral"}>
                            {ROLE_LABEL[m.role] ?? m.role}
                          </Badge>
                          {canManage && m.role !== "owner" ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                setRemoveTarget({
                                  userId: m.userId,
                                  name: m.user.displayName || m.user.username || m.userId,
                                })
                              }
                              className="wsx-danger-ghost"
                              style={{
                                height: 28,
                                padding: "0 8px",
                                borderRadius: radius.sm,
                                border: "1px solid transparent",
                                backgroundColor: "transparent",
                                color: neutral[500],
                                fontSize: fontSize.xs,
                                fontWeight: 500,
                                cursor: busy ? "default" : "pointer",
                                fontFamily: fontFamily.body,
                              }}
                            >
                              移除
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : null}
            </section>
          ) : null}

          {/* 平台管理员区域：全部空间 + 资源迁移（点击分割线式小节，不再堆卡片） */}
          {admin ? (
            <>
              <section
                data-testid="admin-workspaces"
                className="wsx-panel"
              >
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: space.lg, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0 }}>
                    <h3 style={{ ...sectionTitle, fontSize: fontSize.md }}>全部空间</h3>
                    <p style={{ ...sectionDesc, marginTop: 4, fontSize: fontSize.xs }}>
                      仅平台管理员可跨空间只读查看（用于排障 / 协助用户），写操作会被服务端拒绝。
                    </p>
                  </div>
                  <Input
                    testid="admin-workspace-search"
                    value={allSpaceQuery}
                    onChange={(e) => {
                      setAllSpaceQuery(e.target.value);
                      setAllSpaceLimit(20);
                    }}
                    placeholder="搜索空间名称 / 所有者"
                    style={{ width: 240, height: 34 }}
                  />
                </div>
                {allWorkspacesQuery.isLoading ? <p style={{ ...muted, margin: 0 }}>加载中…</p> : null}
                <div style={{ display: "flex", flexDirection: "column", borderTop: `1px solid ${neutral[100]}` }}>
                  {visibleAllSpaces.map((w) => {
                    const viewing = viewWorkspace?.id === w.id;
                    return (
                      <div
                        key={w.id}
                        data-testid={`admin-workspace-row-${w.id}`}
                        className="wsx-row"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.md,
                          padding: `${space.sm + 2}px 4px`,
                          borderBottom: `1px solid ${neutral[100]}`,
                          flexWrap: "wrap",
                        }}
                      >
                        <WorkspaceAvatar name={w.name} system={w.isSystem} size={32} />
                        <div style={{ display: "flex", flexDirection: "column", gap: 2, flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                            <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800], ...baseFont }}>
                              {w.name}
                            </span>
                            <Badge>{w.memberCount} 位成员</Badge>
                            {w.id === currentId ? <Badge tone="brand">当前空间</Badge> : null}
                            {viewing ? <Badge tone="warning">只读查看中</Badge> : null}
                          </div>
                          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                            所有者：{w.ownerDisplayName || w.ownerUsername || "无 / 平台"}
                          </span>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          testid={`admin-workspace-view-${w.id}`}
                          disabled={busy}
                          onClick={() => {
                            setViewWorkspace({ id: w.id, name: w.name });
                            queryClient.clear();
                            router.refresh();
                          }}
                        >
                          {viewing ? "只读查看中" : "平台管理员只读查看"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
                {visibleAllSpaces.length === 0 && !allWorkspacesQuery.isLoading ? (
                  <span style={muted}>没有匹配的空间。</span>
                ) : null}
                <div style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
                  <span style={{ ...muted, fontSize: fontSize.xs }}>
                    显示 {visibleAllSpaces.length} / {filteredAllSpaces.length}
                    {allSpaceQuery.trim() ? `（共 ${allSpaces.length} 个空间）` : ""}
                  </span>
                  {visibleAllSpaces.length < filteredAllSpaces.length ? (
                    <Button
                      variant="outline"
                      size="sm"
                      testid="admin-workspace-load-more"
                      onClick={() => setAllSpaceLimit((n) => n + 20)}
                    >
                      加载更多
                    </Button>
                  ) : null}
                </div>
              </section>

              <section
                data-testid="workspace-relocations"
                className="wsx-panel"
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <h3 style={{ ...sectionTitle, fontSize: fontSize.md }}>资源空间迁移</h3>
                  <p style={{ ...sectionDesc, fontSize: fontSize.xs }}>
                    目标选择 <code style={{ ...mono, fontSize: fontSize.sm, color: neutral[600] }}>平台共享</code>{" "}
                    = 发布为所有空间共享的资源；从平台空间移出 = 回收共享。仅配置 / 能力类资源可迁移。
                  </p>
                </div>
                <div
                  className="ws-reloc-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "150px minmax(140px,1fr) minmax(160px,1fr) minmax(140px,1fr) auto",
                    gap: space.md,
                    alignItems: "end",
                  }}
                >
                  <label style={fieldLabel}>
                    资源类型
                    <select
                      data-testid="reloc-type"
                      className="ws-select"
                      style={{ ...selectStyle, width: "100%" }}
                      value={relocType}
                      onChange={(e) => {
                        setRelocType(e.target.value);
                        setRelocId("");
                        setRelocTarget("");
                      }}
                    >
                      {RELOCATABLE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {RELOCATABLE_LABELS[t] ?? t}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={fieldLabel}>
                    资源名称
                    <select
                      data-testid="reloc-resource-id"
                      className="ws-select"
                      style={{ ...selectStyle, width: "100%" }}
                      value={relocId}
                      disabled={relocCandidatesQuery.isLoading}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setRelocId(nextId);
                        const cand = relocCandidates.find((c) => c.id === nextId);
                        if (cand && relocTarget === cand.workspaceId) {
                          setRelocTarget("");
                        }
                      }}
                    >
                      <option value="">
                        {relocCandidatesQuery.isLoading
                          ? "加载资源中…"
                          : relocCandidatesQuery.isError
                            ? "资源列表加载失败"
                            : relocCandidates.length === 0
                              ? "暂无可迁移资源"
                              : "选择要迁移的资源…"}
                      </option>
                      {relocCandidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} · 所属：{c.workspaceName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={fieldLabel}>
                    目标空间
                    <select
                      data-testid="reloc-target"
                      className="ws-select"
                      style={{ ...selectStyle, width: "100%" }}
                      value={relocTarget}
                      onChange={(e) => setRelocTarget(e.target.value)}
                    >
                      <option value="">目标空间…</option>
                      {allSpaces.map((w) => {
                        const isCurrentOfResource = selectedRelocCandidate?.workspaceId === w.id;
                        return (
                          <option key={w.id} value={w.id}>
                            {w.isSystem ? `平台共享（${w.name}）` : w.name}
                            {isCurrentOfResource ? "（资源当前所在）" : ""}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label style={fieldLabel}>
                    原因（审计）
                    <Input
                      testid="reloc-reason"
                      value={relocReason}
                      onChange={(e) => setRelocReason(e.target.value)}
                      placeholder="可选"
                      style={{ width: "100%", height: 34 }}
                    />
                  </label>
                  <Button
                    variant="primary"
                    size="md"
                    testid="reloc-submit"
                    disabled={busy || !relocId.trim() || !relocTarget.trim() || relocSameWorkspace || readOnlyView}
                    title={readOnlyView ? "只读视图下不可迁移资源" : undefined}
                    onClick={handleRelocate}
                    style={{ height: 34, padding: "0 16px" }}
                  >
                    迁移
                  </Button>
                </div>
                {relocSameWorkspace ? (
                  <div
                    style={{
                      fontSize: fontSize.xs,
                      color: "var(--color-warn-text)",
                      lineHeight: 1.5,
                    }}
                  >
                    资源已在所选目标空间，请选择其它目标空间。
                  </div>
                ) : null}
                <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
                  <span style={{ fontSize: fontSize.xs, fontWeight: 600, color: neutral[500] }}>最近迁移审计</span>
                  {(relocationsQuery.data ?? []).length === 0 && !relocationsQuery.isLoading ? (
                    <span style={{ ...muted, fontSize: fontSize.xs }}>暂无迁移记录</span>
                  ) : (
                    (relocationsQuery.data ?? []).map((r) => (
                      <div
                        key={r.id}
                        data-testid={`relocation-${r.id}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.sm,
                          padding: `${space.xs + 2}px 0`,
                          borderBottom: `1px solid ${neutral[100]}`,
                          flexWrap: "wrap",
                          fontSize: fontSize.xs,
                          color: neutral[500],
                        }}
                      >
                        <span>{new Date(r.createdAt).toLocaleString()}</span>
                        <Badge>{RELOCATABLE_LABELS[r.resourceType] ?? r.resourceType}</Badge>
                        <span style={{ color: neutral[700], fontWeight: 500 }}>
                          {r.resourceName ?? "已删除的资源"}
                        </span>
                        <span>
                          {r.fromWorkspaceName ?? "未知空间"} →{" "}
                          <strong style={{ color: neutral[700] }}>{r.toWorkspaceName ?? "未知空间"}</strong>
                        </span>
                        {r.reason ? <span>（{r.reason}）</span> : null}
                      </div>
                    ))
                  )}
                </div>
              </section>
            </>
          ) : null}

          {systemWorkspace && switchable.length > 0 ? (
            <p style={{ ...muted, margin: 0 }} data-testid="workspace-system-note">
              提示：平台空间（{systemWorkspace.name}）不作为可切换工作空间；其中的内置 Agent 模板 /
              技能 / 工具 / 模型目录在每个空间都可见且只读。
            </p>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={!!removeTarget}
        testid="confirm-remove-workspace-member"
        title="移除空间成员"
        description={`确认将「${removeTarget?.name ?? ""}」移出当前工作空间？移除后该成员将无法访问本空间的团队、任务与产出物。`}
        confirmLabel="移除"
        pendingLabel="移除中…"
        submitting={busy}
        onClose={() => {
          if (!busy) setRemoveTarget(null);
        }}
        onConfirm={async () => {
          if (!removeTarget) return;
          await handleRemove(removeTarget.userId);
          setRemoveTarget(null);
        }}
      />

      {toast ? (
        <Toast
          kind={toast.ok ? "success" : "error"}
          text={toast.text}
          testid={toast.ok ? "workspace-notice" : "workspace-error"}
        />
      ) : null}
    </PageWindow>
  );
}
