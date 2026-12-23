"use client";

/**
 * 团队与成员 · 团队 Tab（列表 + 右侧详情/编辑抽屉）
 * 与成员库共用同一入口：顶部 Tab 切换「团队 / 成员」，团队用列表展示。
 */
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { teamsApi, type TeamDto, type TeamMemberDto } from "@/src/api/teams";
import { isApiError, readableErrorMessage } from "@/lib/errors";
import { AgentAvatar, ConfirmDialog, EmptyState, InlineNotice, MetricCard, PageWindow, Pagination, PrimaryButton, QueryErrorState, RowAction, Skeleton } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import { useReadOnlyView } from "@/hooks/use-read-only-view";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
  layout,
  roles,
  ROLE_KEYS,
  type RoleKey,
} from "@/src/theme/tokens";

/** 团队卡片网格与 hover 反馈（统一任务中心的卡片语言；窄屏自动单列）。 */
const CARD_CSS = `
.team-card { transition: box-shadow .15s ease, border-color .15s ease, transform .15s ease; }
.team-card:hover { border-color: var(--color-neutral-300); box-shadow: ${shadow.md}; transform: translateY(-1px); }
.team-card:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
`;
const TEAM_GRID = "repeat(auto-fill, minmax(min(100%, 440px), 1fr))";

const baseFont = { fontFamily: fontFamily.body } as const;
const PAGE_SIZE = 12;

/** 团队席位 → 头像角色 key（兼容 role 投影与旧 agent.role，非法值回落 developer）。 */
function seatRoleKey(seat?: TeamMemberDto | null): RoleKey {
  if (!seat) return "developer";
  const joined = (seat as unknown as { role?: { key?: string | null } | null }).role?.key;
  const candidate = joined ?? seat.agent?.role ?? null;
  return candidate && (ROLE_KEYS as readonly string[]).includes(candidate)
    ? (candidate as RoleKey)
    : "developer";
}

const panelStyle = {
  borderRadius: radius.lg,
  backgroundColor: "var(--color-surface)",
  border: `1px solid ${neutral[200]}`,
  boxShadow: shadow.sm,
  overflow: "hidden",
} as const;

/** 从粘贴的邀请链接 / 纯 token 中解析 token（支持 ?token= 与裸 token）。 */
function parseInviteToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const match = trimmed.match(/[?&]token=([^&#\s]+)/);
  if (match) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return trimmed;
}
export default function TeamsPage() {
  const router = useRouter();
  const readOnlyView = useReadOnlyView();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(1);
  /** 待确认删除的团队（普通删除确认框）。 */
  const [deleteTarget, setDeleteTarget] = useState<TeamDto | null>(null);
  /** 有执行中任务 → 二次确认强制删除的目标团队。 */
  const [forceTarget, setForceTarget] = useState<TeamDto | null>(null);
  /** 删除失败等操作错误（此前静默关闭弹窗无任何反馈）。 */
  const [actionError, setActionError] = useState<string | null>(null);
  /** 加入团队弹窗（粘贴邀请链接 / token）。 */
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinInput, setJoinInput] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);

  const handleJoinTeam = async () => {
    const token = parseInviteToken(joinInput);
    if (!token) {
      setJoinError("请粘贴邀请链接或邀请码");
      return;
    }
    setJoining(true);
    setJoinError(null);
    try {
      const res = await teamsApi.joinByInvite(token);
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      setJoinOpen(false);
      setJoinInput("");
      router.push(`/teams/${res.teamId}`);
    } catch (err) {
      setJoinError(isApiError(err) ? err.message : "加入团队失败，请稍后重试");
    } finally {
      setJoining(false);
    }
  };

  // 搜索防抖 300ms：避免每敲一个字符就发一次列表请求
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const teamsQuery = useQuery({
    queryKey: ["teams", "list", page, debouncedSearch],
    queryFn: () => teamsApi.list({ page, pageSize: PAGE_SIZE, name: debouncedSearch || undefined }),
  });
  const items = teamsQuery.data?.items ?? [];
  const total = teamsQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // 顶部概览：取全部可见团队聚合（团队数一般不大；与列表共用 ["teams"] 失效前缀）
  const summaryQuery = useQuery({
    queryKey: ["teams", "summary"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
  });
  const allTeams = useMemo(
    () => summaryQuery.data?.items ?? [],
    [summaryQuery.data],
  );
  const summary = useMemo(
    () => ({
      total: summaryQuery.data?.total ?? 0,
      members: allTeams.reduce((sum, t) => sum + (t.members?.length ?? 0), 0),
      activeTasks: allTeams.reduce((sum, t) => sum + (t.activeTaskCount ?? 0), 0),
      reuseOn: allTeams.filter((t) => t.reuseSession).length,
      teamCount: allTeams.length,
    }),
    [allTeams, summaryQuery.data?.total],
  );
  const summaryLoading = summaryQuery.isPending;

  /**
   * 删除团队：202 语义两段式。
   * 1) 先不带 force 调用；若团队有执行中任务（in_progress/blocked）服务端回 409
   *    TEAM_TASK_RUNNING + details.requiresForce，此时改为弹「强制删除」二次确认；
   * 2) 用户确认后带 force=true 重放。
   * 无执行中任务时一次删掉，直接关抽屉。
   */
  const deleteMutation = useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) =>
      teamsApi.remove(id, { force }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      setActionError(null);
      setDeleteTarget(null);
      setForceTarget(null);
    },
    onError: (err) => {
      // 执行中任务 → 转成强制删除二次确认（而不是把错误抛给用户）
      if (isApiError(err) && err.code === "TEAM_TASK_RUNNING") {
        setForceTarget(deleteTarget);
        return;
      }
      setDeleteTarget(null);
      setForceTarget(null);
      setActionError(isApiError(err) ? err.message : "删除团队失败，请稍后重试");
    },
  });

  return (
    <PageWindow testId="teams-list-root" maxWidth={layout.wide} gap={space.md} fill style={{ position: "relative" }}>
      <style>{CARD_CSS}</style>
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: 4, padding: 3, borderRadius: radius.md, backgroundColor: neutral[100], border: `1px solid ${neutral[200]}` }}>
          <button type="button" data-testid="unified-tab-teams" style={{ padding: "5px 16px", border: "none", borderRadius: radius.sm, backgroundColor: "var(--color-surface)", color: "var(--color-accent-text)", fontSize: fontSize.sm, fontWeight: 700, cursor: "pointer", fontFamily: fontFamily.body, boxShadow: shadow.sm, whiteSpace: "nowrap" }}>团队</button>
          <button type="button" data-testid="unified-tab-members" onClick={() => router.push("/members")} style={{ padding: "5px 16px", border: "none", borderRadius: radius.sm, backgroundColor: "transparent", color: neutral[500], fontSize: fontSize.sm, fontWeight: 600, cursor: "pointer", fontFamily: fontFamily.body, whiteSpace: "nowrap" }}>成员</button>
        </div>
        <span style={{ flex: 1 }} />
        <PrimaryButton
          variant="outline"
          testid="join-team-button"
          disabled={!!readOnlyView}
          title={readOnlyView ? `只读视图（${readOnlyView.name}）下不可加入团队` : "粘贴邀请链接加入团队"}
          onClick={() => {
            setJoinError(null);
            setJoinInput("");
            setJoinOpen(true);
          }}
        >
          加入团队
        </PrimaryButton>
        <PrimaryButton
          testid="create-team-button"
          disabled={!!readOnlyView}
          title={readOnlyView ? `只读视图（${readOnlyView.name}）下不可创建团队` : undefined}
          onClick={() => router.push("/teams/new")}
        >
          ＋ 新建团队
        </PrimaryButton>
      </div>

      {/* 页内不再重复顶栏的「团队与成员」（视觉优化清单 AES-06）：
          顶栏已给出模块名，这里只留真正有信息量的说明，避免同一屏出现两次同一个标题。 */}
      <div style={{ fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>
        团队是成员的集合；成员是平台级资产，可加入多个团队。
      </div>

      {actionError && (
        <InlineNotice
          testid="teams-action-error"
          kind="error"
          text={actionError}
          onClose={() => setActionError(null)}
          closeLabel="关闭错误提示"
        />
      )}

      {/* 概览指标卡（统一 MetricCard 规格） */}
      <div
        className="task-center-metrics"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
          gap: space.md,
        }}
      >
        <MetricCard
          label="全部团队"
          value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : summary.total}
          hint="可见团队"
        />
        <MetricCard
          label="团队成员"
          value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : summary.members}
          hint="各团队 Agent 席位合计"
          valueColor="var(--color-primary)"
          dotColor="var(--color-primary)"
        />
        <MetricCard
          label="活跃任务"
          value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : summary.activeTasks}
          hint="进行中 / 阻塞中"
          valueColor={summary.activeTasks > 0 ? "var(--color-accent-text)" : undefined}
          dotColor={summary.activeTasks > 0 ? "var(--color-accent-text)" : undefined}
        />
        <MetricCard
          label="会话复用"
          value={
            summaryLoading ? (
              <Skeleton width={44} height={22} radius={6} />
            ) : (
              `${summary.reuseOn}/${summary.teamCount}`
            )
          }
          hint="开启复用的团队"
          valueColor="#059669"
          dotColor="#059669"
        />
      </div>

      {/* 工具条：搜索 + 数量 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: space.md,
          borderRadius: radius.lg,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          boxShadow: shadow.sm,
        }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 180,
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            padding: `6px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
          }}
        >
          <Icon name="search" size={14} style={{ color: neutral[500] }} />
          <input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="搜索团队名"
            aria-label="搜索团队名"
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              fontSize: fontSize.sm,
              color: neutral[800],
              fontFamily: fontFamily.body,
            }}
          />
        </div>
        <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
          共 {total} 个团队
        </span>
      </div>

      {teamsQuery.isPending ? (
        <div
          data-testid="teams-loading"
          aria-busy="true"
          aria-label="团队列表加载中"
          style={{ display: "grid", gridTemplateColumns: TEAM_GRID, gap: space.md }}
        >
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.md,
                padding: space.lg,
                borderRadius: radius.lg,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <div style={{ display: "flex", gap: space.md }}>
                <Skeleton width={44} height={44} radius={10} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                  <Skeleton width="46%" height={14} />
                  <Skeleton width="80%" height={11} />
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                {[0, 1, 2, 3].map((j) => (
                  <Skeleton key={j} width={28} height={28} radius="50%" />
                ))}
                <Skeleton width="30%" height={11} style={{ marginLeft: "auto" }} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm, paddingTop: space.sm, borderTop: `1px solid ${neutral[100]}` }}>
                <Skeleton width={84} height={18} radius={999} />
                <Skeleton width={110} height={12} />
              </div>
            </div>
          ))}
        </div>
      ) : teamsQuery.isError && items.length === 0 ? (
        <div style={panelStyle}>
          <QueryErrorState
            testid="teams-list-error"
            message={readableErrorMessage(teamsQuery.error, "加载团队列表失败，请重试")}
            onRetry={() => void teamsQuery.refetch()}
          />
        </div>
      ) : items.length === 0 ? (
        <div style={panelStyle}>
          {debouncedSearch ? (
            <EmptyState
              title="没有匹配的团队"
              description={`未找到名称包含「${debouncedSearch}」的团队，换个关键词试试`}
              icon={<Icon name="teams" size={24} strokeWidth={1.5} />}
              action={
                <PrimaryButton variant="outline" onClick={() => setSearch("")}>
                  清除搜索
                </PrimaryButton>
              }
            />
          ) : (
            <EmptyState
              title="还没有团队"
              description={
                readOnlyView
                  ? `当前为管理员只读视图「${readOnlyView.name}」，不可创建团队`
                  : "创建第一个团队，邀请成员与 Agent 开始协作"
              }
              icon={<Icon name="teams" size={24} strokeWidth={1.5} />}
              action={
                readOnlyView ? undefined : (
                  <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap", justifyContent: "center" }}>
                    <PrimaryButton onClick={() => router.push("/teams/new")}>
                      ＋ 新建团队
                    </PrimaryButton>
                    <PrimaryButton
                      variant="outline"
                      testid="empty-join-team-button"
                      onClick={() => {
                        setJoinError(null);
                        setJoinInput("");
                        setJoinOpen(true);
                      }}
                    >
                      使用邀请链接加入
                    </PrimaryButton>
                  </div>
                )
              }
            />
          )}
        </div>
      ) : (
        <>
          <div
            data-testid="teams-grid"
            style={{ display: "grid", gridTemplateColumns: TEAM_GRID, gap: space.md, alignItems: "stretch" }}
          >
            {items.map((team) => {
              const mainSeat = team.members.find((m) => m.id === team.mainAgentMemberId) ?? null;
              const mainRoleKey = seatRoleKey(mainSeat);
              const mainName = mainSeat?.member?.name ?? mainSeat?.alias ?? null;
              return (
                <div
                  key={team.id}
                  data-testid="team-row"
                  data-team-id={team.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`查看团队：${team.name}`}
                  title="点击查看团队详情"
                  onClick={() => router.push(`/teams/${team.id}`)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      router.push(`/teams/${team.id}`);
                    }
                  }}
                  className="team-card"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.md,
                    padding: space.lg,
                    borderRadius: radius.lg,
                    backgroundColor: "var(--color-surface)",
                    border: `1px solid ${neutral[200]}`,
                    boxShadow: shadow.sm,
                    cursor: "pointer",
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: space.md, minWidth: 0 }}>
                    <AgentAvatar
                      role="product"
                      size="lg"
                      shape="square"
                      dot={false}
                      initials={team.name.slice(0, 1)}
                      style={{
                        backgroundImage: "linear-gradient(135deg, var(--color-brand-fill-hover), var(--color-brand-fill))",
                        color: "#FFF",
                        border: "none",
                      }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                        <span style={{ fontSize: fontSize.lg, fontWeight: 700, color: neutral[900], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                          {team.name}
                        </span>
                        <span
                          style={{
                            flexShrink: 0,
                            fontSize: fontSize.xs,
                            fontWeight: 600,
                            padding: "1px 8px",
                            borderRadius: radius.pill,
                            color: team.reuseSession ? "var(--color-success-text)" : neutral[500],
                            backgroundColor: team.reuseSession ? "rgba(16,185,129,0.10)" : neutral[50],
                            border: `1px solid ${team.reuseSession ? "rgba(16,185,129,0.28)" : neutral[200]}`,
                          }}
                        >
                          {team.reuseSession ? "复用会话 · 开启" : "每任务新会话"}
                        </span>
                      </div>
                      <div
                        style={{
                          marginTop: 4,
                          fontSize: fontSize.sm,
                          color: neutral[500],
                          lineHeight: 1.6,
                          display: "-webkit-box",
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                        }}
                      >
                        {team.description || "暂无描述"}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center" }} aria-hidden>
                        {team.members.slice(0, 5).map((seat, idx) => (
                          <span
                            key={seat.id}
                            style={{
                              display: "inline-flex",
                              marginLeft: idx === 0 ? 0 : -8,
                              borderRadius: "50%",
                              zIndex: 10 - idx,
                              boxShadow: "0 0 0 2px var(--color-surface)",
                            }}
                          >
                            <AgentAvatar role={seatRoleKey(seat)} size="sm" dot={false} />
                          </span>
                        ))}
                        {team.members.length === 0 && (
                          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>暂无成员</span>
                        )}
                      </div>
                      <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
                        成员 {team.members.length}
                        {team.members.length > 5 ? `（+${team.members.length - 5}）` : ""}
                      </span>
                    </div>
                    <span aria-hidden style={{ width: 1, height: 16, backgroundColor: neutral[200], flexShrink: 0 }} />
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>主 Agent</span>
                      {mainSeat ? (
                        <>
                          <AgentAvatar role={mainRoleKey} size="sm" dot={false} />
                          <span style={{ fontSize: fontSize.xs, fontWeight: 600, color: neutral[800], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {mainName}
                          </span>
                          <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>
                            {roles[mainRoleKey].label}
                          </span>
                        </>
                      ) : (
                        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>未设置</span>
                      )}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingTop: space.sm, borderTop: `1px solid ${neutral[100]}` }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: fontSize.xs,
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: radius.pill,
                        color: team.activeTaskCount ? "var(--color-accent-text)" : neutral[500],
                        backgroundColor: team.activeTaskCount ? "var(--color-accent-soft)" : neutral[50],
                        border: `1px solid ${team.activeTaskCount ? "color-mix(in srgb, var(--color-primary) 30%, transparent)" : neutral[200]}`,
                      }}
                    >
                      活跃任务 {team.activeTaskCount ?? 0}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.xs, color: neutral[500] }}>
                      <Icon name="refresh" size={12} />
                      更新于 {new Date(team.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    </span>
                    <span style={{ flex: 1 }} />
                    <div className="teams-row-actions" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <RowAction
                        tone="accent"
                        onClick={(e) => { e.stopPropagation(); router.push(`/chat?c=${encodeURIComponent(`group:${team.id}`)}`); }}
                      >
                        进入会话
                      </RowAction>
                      <RowAction
                        tone="accent"
                        onClick={(e) => { e.stopPropagation(); router.push(`/teams/${team.id}`); }}
                      >
                        编辑
                      </RowAction>
                      <RowAction
                        tone="danger"
                        testid="team-row-delete"
                        onClick={(e) => { e.stopPropagation(); setActionError(null); setDeleteTarget(team); }}
                      >
                        删除
                      </RowAction>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.sm,
              padding: `${space.sm}px ${space.xs}px`,
              fontSize: fontSize.xs,
              color: neutral[500],
            }}
          >
            <span>共 {total} 个团队 · 每页 {PAGE_SIZE} 条</span>
            <span style={{ flex: 1 }} />
            {totalPages > 1 && <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />}
          </div>
        </>
      )}

      {/* 删除团队：普通确认（无执行中任务时一次删掉；有执行中任务则由 onError 转强制确认框） */}
      <ConfirmDialog
        open={!!deleteTarget}
        testid="team-delete-confirm"
        title="删除团队"
        description={(() => {
          if (!deleteTarget) return "";
          const taskName = deleteTarget.currentTaskTitle ?? deleteTarget.currentTaskId;
          const taskPart = taskName ? `该团队的关联任务「${taskName}」及其产出物、消息会一并删除。` : "该团队暂无关联任务。";
          return `确认删除团队「${deleteTarget.name}」？${taskPart}此操作不可恢复。`;
        })()}
        confirmLabel="删除"
        submitting={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate({ id: deleteTarget.id });
        }}
        onClose={() => setDeleteTarget(null)}
      />

      {/* 强制删除：团队有执行中任务时，二次确认后带 force=true 重放 */}
      <ConfirmDialog
        open={!!forceTarget}
        testid="team-force-delete-confirm"
        title="团队有执行中的任务"
        description={(() => {
          if (!forceTarget) return "";
          const taskName = forceTarget.currentTaskTitle ?? forceTarget.currentTaskId ?? "未知任务";
          return `团队「${forceTarget.name}」有正在执行的任务「${taskName}」。强制删除会连同该任务一起删除，正在执行的 Agent 输出将丢失且无法恢复。确认强制删除？`;
        })()}
        confirmLabel="强制删除"
        pendingLabel="删除中…"
        submitting={deleteMutation.isPending}
        onConfirm={() => {
          if (forceTarget) deleteMutation.mutate({ id: forceTarget.id, force: true });
        }}
        onClose={() => setForceTarget(null)}
      />

      {/* 加入团队：粘贴邀请链接 / token */}
      {joinOpen && (
        <div
          data-testid="join-team-modal"
          role="dialog"
          aria-modal="true"
          aria-label="加入团队"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !joining) setJoinOpen(false);
          }}
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 60,
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "center",
            paddingTop: "10%",
            ...baseFont,
          }}
        >
          <div
            aria-hidden
            data-testid="join-team-mask"
            onClick={() => {
              if (!joining) setJoinOpen(false);
            }}
            style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
          />
          <div
            style={{
              position: "relative",
              width: 460,
              maxWidth: "calc(100% - 48px)",
              display: "flex",
              flexDirection: "column",
              gap: space.md,
              padding: space.xl,
              borderRadius: radius.lg,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
              boxShadow: shadow.lg,
            }}
          >
            <div>
              <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900] }}>加入团队</div>
              <div style={{ marginTop: space.xs, fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>
                粘贴团队管理员分享的邀请链接或邀请码，加入后即可查看团队会话、任务与文档。
              </div>
            </div>
            <input
              autoFocus
              data-testid="join-team-input"
              aria-label="邀请链接或邀请码"
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="粘贴邀请链接（https://…/teams/join?token=…）或邀请码"
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: `${space.md}px ${space.lg}px`,
                borderRadius: radius.md,
                border: `1px solid ${joinError ? "var(--color-danger-text)" : neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[800],
                fontSize: fontSize.sm,
                fontFamily: fontFamily.body,
              }}
            />
            {joinError && (
              <div data-testid="join-team-error" role="alert" style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>
                {joinError}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: space.sm }}>
              <PrimaryButton variant="outline" disabled={joining} onClick={() => setJoinOpen(false)}>
                取消
              </PrimaryButton>
              <PrimaryButton testid="join-team-confirm" disabled={joining} onClick={() => void handleJoinTeam()}>
                {joining ? "加入中…" : "加入团队"}
              </PrimaryButton>
            </div>
          </div>
        </div>
      )}
    </PageWindow>
  );
}