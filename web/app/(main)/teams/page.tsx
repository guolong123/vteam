"use client";

/**
 * 团队与成员 · 团队 Tab（列表 + 右侧详情/编辑抽屉）
 * 与成员库共用同一入口：顶部 Tab 切换「团队 / 成员」，团队用列表展示。
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { teamsApi, type TeamDto } from "@/src/api/teams";
import { isApiError, readableErrorMessage } from "@/lib/errors";
import { AgentAvatar, ConfirmDialog, EmptyState, InlineNotice, PageWindow, Pagination, PrimaryButton, QueryErrorState, RowAction, Skeleton } from "@/src/components/ui";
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
} from "@/src/theme/tokens";

/** 数据表格统一观感（视觉优化清单 AES-08）：
 * - hover 浅底：此前行背景全透明、hover 无任何变化，长表容易串行；
 * - 表头 sticky：此前 position:static，表体滚动后列名消失；
 * - 行高统一 56（原 teams 57 / members 55 / users 69）。 */
const TABLE_CSS = `
.table-row { transition: background-color .15s ease; }
.table-row:hover { background-color: var(--color-neutral-50); }
.table-head { position: sticky; top: 0; z-index: 1; }
/* 移动端降级：表格转为竖向卡片，操作按钮不再被裁切 */
@media (max-width: 767px) {
  .teams-head { display: none !important; }
  .teams-row { display: flex !important; flex-direction: column; align-items: stretch !important; gap: 6px !important; padding: 12px !important; }
  .teams-row > span { text-align: left !important; }
  .teams-row-actions { justify-content: flex-start !important; flex-wrap: wrap; padding-top: 4px; }
  .teams-cell-members::before { content: "成员："; color: var(--color-neutral-500); }
  .teams-cell-main::before { content: "主 Agent："; color: var(--color-neutral-500); }
  .teams-cell-active::before { content: "活跃任务："; color: var(--color-neutral-500); }
  .teams-cell-reuse::before { content: "会话复用："; color: var(--color-neutral-500); }
  .teams-cell-updated::before { content: "更新："; color: var(--color-neutral-500); }
}
`;

const baseFont = { fontFamily: fontFamily.body } as const;
const PAGE_SIZE = 12;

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
// 团队列收窄到 minmax(200px,1.5fr)、数值列对齐用等宽数字（视觉优化清单 AES-09）
const GRID = "minmax(200px,1.5fr) 80px 150px 90px 90px 120px 190px";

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
      <style>{TABLE_CSS}</style>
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

      <div style={{ display: "flex", gap: space.sm, alignItems: "center" }}>
        <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="搜索团队名" style={{ width: 280, padding: `${space.sm}px ${space.md}px`, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)", fontSize: fontSize.sm, color: neutral[800], fontFamily: fontFamily.body, outline: "none" }} />

      </div>

      {/* 列表卡：flex:1 撑满可用高度 + 表体独立滚动（视觉优化清单 AES-03）
          此前卡片按内容高度渲染 → 只有 3~5 行时下方空出 340px 页面底色，像没加载完。 */}
      <div style={{ flexShrink: 0, maxHeight: "100%", minHeight: 0, display: "flex", flexDirection: "column", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg, overflow: "hidden", backgroundColor: "var(--color-surface)" }}>
        <div className="table-head teams-head" style={{ flexShrink: 0, display: "grid", gridTemplateColumns: GRID, gap: space.sm, padding: `${space.sm}px ${space.md}px`, backgroundColor: neutral[50], borderBottom: `1px solid ${neutral[200]}`, fontSize: fontSize.xs, color: neutral[500], fontWeight: 600 }}>
          <span>团队</span><span style={{ textAlign: "right" }}>成员</span><span>主 Agent</span><span style={{ textAlign: "right" }}>活跃任务</span><span style={{ textAlign: "center" }}>会话复用</span><span>更新时间</span><span style={{ textAlign: "right" }}>操作</span>
        </div>
        {teamsQuery.isPending ? (
          <div data-testid="teams-loading" aria-busy="true" aria-label="团队列表加载中" style={{ display: "flex", flexDirection: "column" }}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: GRID, gap: space.sm, padding: `${space.sm + 2}px ${space.md}px`, alignItems: "center", borderBottom: `1px solid ${neutral[100]}`, minHeight: 56 }}>
                <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                  <Skeleton width={32} height={32} radius={8} />
                  <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                    <Skeleton width="52%" height={12} />
                    <Skeleton width="68%" height={10} />
                  </div>
                </div>
                <Skeleton width={20} height={12} style={{ marginLeft: "auto" }} />
                <Skeleton width="70%" height={12} />
                <Skeleton width={20} height={12} style={{ marginLeft: "auto" }} />
                <Skeleton width={32} height={12} style={{ margin: "0 auto" }} />
                <Skeleton width={84} height={12} />
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <Skeleton width={32} height={12} />
                  <Skeleton width={32} height={12} />
                  <Skeleton width={32} height={12} />
                </div>
              </div>
            ))}
          </div>
        ) : teamsQuery.isError && items.length === 0 ? (
          <QueryErrorState
            testid="teams-list-error"
            message={readableErrorMessage(teamsQuery.error, "加载团队列表失败，请重试")}
            onRetry={() => void teamsQuery.refetch()}
          />
        ) : items.length === 0 ? (
          debouncedSearch ? (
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
          )
        ) : (
          <div style={{ minHeight: 0, overflowY: "auto" }}>
          {items.map((team) => {
            const mainSeat = team.members.find((m) => m.id === team.mainAgentMemberId);
            return (
              <div key={team.id} data-testid="team-row" data-team-id={team.id} onClick={() => router.push(`/teams/${team.id}`)} className="table-row teams-row" style={{ display: "grid", gridTemplateColumns: GRID, gap: space.sm, padding: `${space.sm + 2}px ${space.md}px`, alignItems: "center", borderBottom: `1px solid ${neutral[100]}`, cursor: "pointer", minHeight: 56 }}>
                <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                  <AgentAvatar role="product" size="md" shape="square" dot={false} initials={team.name.slice(0, 1)} style={{ backgroundImage: "linear-gradient(135deg, var(--color-brand-fill-hover), var(--color-brand-fill))", color: "#FFF", border: "none" }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{team.name}</div>
                    <div style={{ fontSize: fontSize.xs, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{team.description || "暂无描述"}</div>
                  </div>
                </div>
                <span className="teams-cell-members" style={{ textAlign: "right", fontSize: fontSize.sm, color: neutral[700], fontVariantNumeric: "tabular-nums" }}>{team.members.length}</span>
                <span className="teams-cell-main" style={{ fontSize: fontSize.xs, color: neutral[700], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{mainSeat?.member?.name ?? mainSeat?.alias ?? "—"}</span>
                <span className="teams-cell-active" style={{ textAlign: "right", fontSize: fontSize.sm, color: team.activeTaskCount ? "var(--color-accent-text)" : neutral[500], fontVariantNumeric: "tabular-nums" }}>{team.activeTaskCount ?? 0}</span>
                <span className="teams-cell-reuse" style={{ textAlign: "center", fontSize: fontSize.xs, color: team.reuseSession ? "var(--color-success-text)" : neutral[500] }}>{team.reuseSession ? "开启" : "关闭"}</span>
                <span className="teams-cell-updated" style={{ fontSize: 12, color: neutral[500] }}>{new Date(team.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                <div className="teams-row-actions" style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" }}>
                  <RowAction
                    tone="accent"
                    onClick={(e) => { e.stopPropagation(); router.push(`/chat?c=${encodeURIComponent(`group:${team.id}`)}`); }}
                  >
                    会话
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
            );
          })}
          {/* 列表收尾提示：数据不足一屏时，用一条弱文案给滚动区收口，
              避免大片纯白看起来像「没加载完」（AES-03） */}
          {items.length < PAGE_SIZE && (
            <div
              style={{
                padding: `${space.lg}px 0`,
                textAlign: "center",
                fontSize: fontSize.xs,
                color: neutral[300],
                letterSpacing: "0.02em",
              }}
            >
              — 已显示全部 {items.length} 个团队 —
            </div>
          )}
          </div>
        )}
        {/* 卡片固定底条：统计 + 分页（视觉优化清单 AES-03 —— 让撑满的容器底部有内容锚点，
            而不是一整块空白；分页也从上方的浮动块收进表格内，符合数据表格的通行布局） */}
        <div
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            padding: `${space.sm}px ${space.md}px`,
            borderTop: `1px solid ${neutral[100]}`,
            backgroundColor: "var(--color-surface)",
            fontSize: fontSize.xs,
            color: neutral[500],
          }}
        >
          <span>共 {total} 个团队 · 每页 {PAGE_SIZE} 条</span>
          <span style={{ flex: 1 }} />
          {totalPages > 1 && <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />}
        </div>
      </div>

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