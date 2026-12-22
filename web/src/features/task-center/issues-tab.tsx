"use client";

/**
 * 任务中心 · Issue Tab
 * =============================================================
 * 跨团队 Issue 总览：
 * - 聚合当前用户可见团队的 Issue（GET /teams → 对各团队 GET /issues?teamId=，
 *   无权限团队经 allSettled 跳过并提示，不阻塞其余团队）。
 * - 支持团队 / 状态 / 关键词筛选、顶部指标摘要、行内状态流转与详情弹窗。
 * - 数据键以 ["issues", ...] 开头：IssueStatusActions 等既有失效逻辑可直接命中刷新。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { teamsApi, type TeamDto } from "@/src/api/teams";
import { readableErrorMessage } from "@/lib/errors";
import { EmptyState, MetricCard, QueryErrorState, Skeleton } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import { IssueStatusActions } from "@/src/components/tasks/issue-status-actions";
import { IssueDetailModal } from "@/src/components/tasks/issue-detail-modal";
import { ISSUE_PRIORITY_BADGE } from "@/src/components/tasks/task-detail-types";
import {
  listCardStyle,
  primaryLinkStyle,
  secondaryButtonStyle,
  selectInputStyle,
  toolbarStyle,
} from "./shared";
import type {
  IssueItem,
  IssuePriority,
  IssueStatus,
  IssuesResponse,
} from "@/src/types/issues";
import { formatDateTime } from "@/lib/datetime-format";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const STATUS_META: Record<
  IssueStatus,
  { label: string; color: string; bg: string; border: string }
> = {
  open: {
    label: "待处理",
    color: "var(--color-neutral-600)",
    bg: "var(--color-neutral-50)",
    border: "var(--color-neutral-300)",
  },
  in_progress: {
    label: "进行中",
    color: "var(--color-primary)",
    bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
    border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
  },
  resolved: {
    label: "已解决",
    color: "#059669",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.28)",
  },
  closed: {
    label: "已关闭",
    color: "var(--color-neutral-500)",
    bg: "var(--color-neutral-100)",
    border: "var(--color-neutral-200)",
  },
  rejected: {
    label: "已拒绝",
    color: "#DC2626",
    bg: "rgba(239,68,68,0.10)",
    border: "rgba(239,68,68,0.22)",
  },
};

const STATUS_OPTIONS: Array<{ value: "all" | IssueStatus; label: string }> = [
  { value: "all", label: "全部状态" },
  { value: "open", label: "待处理" },
  { value: "in_progress", label: "进行中" },
  { value: "resolved", label: "已解决" },
  { value: "closed", label: "已关闭" },
  { value: "rejected", label: "已拒绝" },
];

interface IssueWithTeam extends IssueItem {
  teamId: string;
  teamName: string;
}

interface AggregatedIssues {
  items: IssueWithTeam[];
  /** 无权限查看 Issue 的团队名（管理员可见团队但非其成员时会出现）。 */
  failedTeams: string[];
}

export function TaskCenterIssuesTab() {
  const queryClient = useQueryClient();
  const [teamFilter, setTeamFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<"all" | IssueStatus>("all");
  const [keyword, setKeyword] = useState("");
  const [detailIssue, setDetailIssue] = useState<IssueWithTeam | null>(null);

  // 支持从旧 /issues?teamId= 链接带入团队筛选
  useEffect(() => {
    const tid = new URLSearchParams(window.location.search).get("teamId");
    if (tid) setTeamFilter(tid);
  }, []);

  const teamsQuery = useQuery({
    queryKey: ["teams", "task-center-issues"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
  });
  const teams: TeamDto[] = useMemo(
    () => teamsQuery.data?.items ?? [],
    [teamsQuery.data],
  );
  const teamKey = teams.map((t) => t.id).join(",");

  const issuesQuery = useQuery({
    // 前缀 "issues" → IssueStatusActions/详情弹窗 invalidateQueries(["issues"]) 可联动刷新
    queryKey: ["issues", "task-center", teamKey],
    queryFn: async (): Promise<AggregatedIssues> => {
      const settled = await Promise.allSettled(
        teams.map(async (team) => {
          const res = await api.get<IssuesResponse>("/issues", {
            query: { teamId: team.id, page: 1, pageSize: 100 },
          });
          return { team, items: res.items ?? [] };
        }),
      );
      const items: IssueWithTeam[] = [];
      const failedTeams: string[] = [];
      settled.forEach((result, index) => {
        if (result.status === "fulfilled") {
          for (const issue of result.value.items) {
            items.push({
              ...issue,
              teamId: result.value.team.id,
              teamName: result.value.team.name,
            });
          }
        } else {
          failedTeams.push(teams[index].name);
        }
      });
      items.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      return { items, failedTeams };
    },
    enabled: teams.length > 0,
  });

  const allIssues = useMemo(
    () => issuesQuery.data?.items ?? [],
    [issuesQuery.data],
  );
  const failedTeams = issuesQuery.data?.failedTeams ?? [];
  const loading = teamsQuery.isPending || (teams.length > 0 && issuesQuery.isPending);

  const summary = useMemo(() => {
    const count = (status: IssueStatus) =>
      allIssues.filter((i) => i.status === status).length;
    return {
      total: allIssues.length,
      open: count("open"),
      inProgress: count("in_progress"),
      resolved: count("resolved"),
    };
  }, [allIssues]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return allIssues.filter((issue) => {
      if (teamFilter !== "all" && issue.teamId !== teamFilter) return false;
      if (statusFilter !== "all" && issue.status !== statusFilter) return false;
      if (kw) {
        const hay = `${issue.title} ${issue.taskTitle ?? ""} ${issue.teamName}`
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [allIssues, teamFilter, statusFilter, keyword]);

  const filtersActive =
    teamFilter !== "all" || statusFilter !== "all" || keyword.trim() !== "";

  // 详情弹窗需要所属任务的团队实例作为指派候选（懒加载）
  const detailTaskQuery = useQuery({
    queryKey: ["task", detailIssue?.taskId],
    queryFn: () =>
      api.get<{
        instances?: Array<{
          id: string;
          alias?: string | null;
          name?: string | null;
          role?: string | null;
        }>;
      }>(`/tasks/${detailIssue!.taskId}`),
    enabled: !!detailIssue?.taskId,
    retry: false,
  });
  const detailAgents = useMemo(
    () =>
      (detailTaskQuery.data?.instances ?? []).map((inst) => ({
        id: inst.id,
        name: inst.alias ?? inst.name ?? inst.id,
        role: inst.role ?? null,
      })),
    [detailTaskQuery.data],
  );

  const retryAll = () => {
    void teamsQuery.refetch();
    if (teams.length > 0) void issuesQuery.refetch();
  };

  return (
    <div
      data-testid="task-center-issues"
      style={{ display: "flex", flexDirection: "column", gap: space.lg, ...baseFont }}
    >
      {/* 汇总指标（统一走 MetricCard 规格） */}
      <div
        className="task-center-metrics"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
          gap: space.md,
        }}
      >
        <MetricCard
          label="全部 Issue"
          value={loading ? <Skeleton width={36} height={22} radius={6} /> : summary.total}
          hint="可见团队汇总"
        />
        <MetricCard
          label="待处理"
          value={loading ? <Skeleton width={36} height={22} radius={6} /> : summary.open}
          hint="等待开始处理"
          valueColor="#D97706"
          dotColor="#D97706"
        />
        <MetricCard
          label="进行中"
          value={loading ? <Skeleton width={36} height={22} radius={6} /> : summary.inProgress}
          hint="正在推进"
          valueColor="var(--color-primary)"
          dotColor="var(--color-primary)"
        />
        <MetricCard
          label="已解决"
          value={loading ? <Skeleton width={36} height={22} radius={6} /> : summary.resolved}
          hint="待关闭"
          valueColor="#059669"
          dotColor="#059669"
        />
      </div>

      {/* 工具条 */}
      <div style={toolbarStyle}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: fontSize.xs, color: neutral[500] }}>
          团队
          <select
            data-testid="task-center-issue-team-filter"
            aria-label="按团队筛选 Issue"
            value={teamFilter}
            onChange={(e) => setTeamFilter(e.target.value)}
            style={{ ...selectInputStyle, maxWidth: 200 }}
          >
            <option value="all">全部可见团队</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: fontSize.xs, color: neutral[500] }}>
          状态
          <select
            data-testid="task-center-issue-status-filter"
            aria-label="按状态筛选 Issue"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "all" | IssueStatus)}
            style={{ ...selectInputStyle, maxWidth: 160 }}
          >
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </label>
        <div
          style={{
            flex: 1,
            minWidth: 200,
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            padding: `5px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
          }}
        >
          <Icon name="search" size={14} style={{ color: neutral[500] }} />
          <input
            data-testid="task-center-issue-search"
            aria-label="搜索 Issue 标题或任务"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索 Issue 标题 / 任务名…"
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
          共 {filtered.length} 条
        </span>
      </div>

      {failedTeams.length > 0 && (
        <div
          data-testid="task-center-issues-partial-hint"
          style={{ fontSize: fontSize.xs, color: neutral[500] }}
        >
          已汇总你有权限查看的团队；另有 {failedTeams.length} 个团队无权查看（非团队成员）。
        </div>
      )}

      {/* 内容区 */}
      {teamsQuery.isPending ? (
        <div data-testid="task-center-issues-loading" aria-busy="true" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: space.md, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}>
              <div style={{ display: "flex", gap: space.sm }}>
                <Skeleton width={48} height={18} radius={999} />
                <Skeleton width={54} height={18} radius={999} />
              </div>
              <Skeleton width="46%" height={14} />
              <Skeleton width="82%" height={11} />
            </div>
          ))}
        </div>
      ) : teamsQuery.isError ? (
        <QueryErrorState
          testid="task-center-issues-error"
          message={readableErrorMessage(teamsQuery.error, "加载团队列表失败，请重试")}
          onRetry={retryAll}
        />
      ) : teams.length === 0 ? (
        <EmptyState
          title="还没有团队"
          description="先创建或加入团队，团队任务里的 Issue 会汇总到这里。"
          icon={<Icon name="issues" size={26} strokeWidth={1.5} />}
          action={
            <Link href="/teams/new" style={primaryLinkStyle}>
              新建团队
            </Link>
          }
        />
      ) : issuesQuery.isPending ? (
        <div data-testid="task-center-issues-loading" aria-busy="true" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: space.md, borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}>
              <div style={{ display: "flex", gap: space.sm }}>
                <Skeleton width={48} height={18} radius={999} />
                <Skeleton width={54} height={18} radius={999} />
              </div>
              <Skeleton width="46%" height={14} />
              <Skeleton width="82%" height={11} />
            </div>
          ))}
        </div>
      ) : issuesQuery.isError ? (
        <QueryErrorState
          testid="task-center-issues-error"
          message={readableErrorMessage(issuesQuery.error, "加载 Issue 列表失败，请重试")}
          onRetry={retryAll}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          testid="task-center-issues-empty"
          title={filtersActive ? "没有符合条件的 Issue" : "还没有 Issue"}
          description={
            filtersActive
              ? "可以尝试切换团队或状态，或清空搜索关键词。"
              : "在任务会话中用 Issue 跟踪需求与缺陷，创建后会汇总到这里。"
          }
          icon={<Icon name="issues" size={26} strokeWidth={1.5} />}
          action={
            filtersActive ? (
              <button
                type="button"
                onClick={() => {
                  setTeamFilter("all");
                  setStatusFilter("all");
                  setKeyword("");
                }}
                style={secondaryButtonStyle}
              >
                清空筛选
              </button>
            ) : (
              <Link
                href={
                  teams[0]
                    ? `/chat?c=${encodeURIComponent(`group:${teams[0].id}`)}`
                    : "/chat"
                }
                style={primaryLinkStyle}
              >
                进入团队会话
              </Link>
            )
          }
        />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {filtered.map((issue) => {
            const statusMeta = STATUS_META[issue.status] ?? STATUS_META.open;
            const priorityMeta = ISSUE_PRIORITY_BADGE[issue.priority as IssuePriority] ?? ISSUE_PRIORITY_BADGE.medium;
            const assignee = issue.assigneeAgentName ?? issue.assigneeUserName;
            return (
              <div
                key={issue.id}
                data-testid="task-center-issue-row"
                data-issue-id={issue.id}
                role="button"
                tabIndex={0}
                onClick={() => setDetailIssue(issue)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setDetailIssue(issue);
                  }
                }}
                style={{
                  ...listCardStyle,
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: space.md,
                  cursor: "pointer",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        padding: "1px 8px",
                        borderRadius: radius.pill,
                        fontSize: fontSize.xs,
                        fontWeight: 600,
                        color: statusMeta.color,
                        backgroundColor: statusMeta.bg,
                        border: `1px solid ${statusMeta.border}`,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {statusMeta.label}
                    </span>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        padding: "1px 8px",
                        borderRadius: radius.pill,
                        fontSize: fontSize.xs,
                        fontWeight: 600,
                        color: priorityMeta.color,
                        backgroundColor: priorityMeta.bg,
                        border: `1px solid ${priorityMeta.border}`,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {priorityMeta.label}
                    </span>
                    {issue.tags?.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        style={{
                          fontSize: fontSize.xs,
                          color: neutral[600],
                          backgroundColor: neutral[50],
                          border: `1px solid ${neutral[200]}`,
                          borderRadius: radius.pill,
                          padding: "1px 8px",
                        }}
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                  <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[900], lineHeight: 1.5, overflowWrap: "anywhere" }}>
                    {issue.title}
                  </div>
                  {issue.description && (
                    <div
                      style={{
                        fontSize: fontSize.sm,
                        color: neutral[500],
                        lineHeight: 1.6,
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      }}
                    >
                      {issue.description}
                    </div>
                  )}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: `${space.xs}px ${space.md}px`,
                      fontSize: fontSize.xs,
                      color: neutral[500],
                      paddingTop: 2,
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <Icon name="tasks" size={12} />
                      {issue.taskTitle ?? "未知任务"}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <Icon name="teams" size={12} />
                      {issue.teamName}
                    </span>
                    <span>指派：{assignee ?? "未指派"}</span>
                    <span>创建于 {formatDateTime(issue.createdAt)}</span>
                  </div>
                </div>
                <div
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0 }}
                >
                  <IssueStatusActions
                    issueId={issue.id}
                    status={issue.status}
                    onSettled={() => {
                      void issuesQuery.refetch();
                      void queryClient.invalidateQueries({ queryKey: ["issues"] });
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <IssueDetailModal
        issueId={detailIssue?.id ?? null}
        open={!!detailIssue}
        onClose={() => setDetailIssue(null)}
        agents={detailAgents}
        onChanged={() => {
          void issuesQuery.refetch();
          void queryClient.invalidateQueries({ queryKey: ["issues"] });
        }}
      />
    </div>
  );
}


