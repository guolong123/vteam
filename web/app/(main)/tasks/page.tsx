"use client";

/**
 * 任务列表页（/tasks）
 * =============================================================
 * - 专门展示任务列表，支持按团队/状态筛选 + 标题关键词搜索 + 分页；
 * - 团队下拉只展示 GET /teams 返回的可见团队（管理员=当前空间全部团队，
 *   普通用户=已加入团队）；任务查询同样由服务端按可见团队过滤，不信任前端参数；
 * - 支持从 /tasks?teamId= 进入并预选团队（团队右栏「全部任务」入口）。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { isApiError } from "@/lib/errors";
import { teamsApi } from "@/src/api/teams";
import { tasksApi, type TaskHistoryItem } from "@/src/api/tasks";
import { EmptyState, MetricCard, Pagination, Skeleton } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import { TaskDetailDrawer } from "@/src/components/tasks/TaskDetailDrawer";
import { TaskCenterIssuesTab } from "@/src/features/task-center/issues-tab";
import { TaskCenterDocsTab } from "@/src/features/task-center/docs-tab";
import { OnboardingGuide } from "@/src/components/onboarding/onboarding-guide";
import {
  primaryLinkStyle,
  secondaryButtonStyle,
  selectInputStyle,
  toolbarStyle,
} from "@/src/features/task-center/shared";
import { formatDateTime } from "@/lib/datetime-format";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import { STATUS_LABEL, type TaskApiStatus } from "@/src/types/task-status";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };
const PAGE_SIZE = 20;

const STATUS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "全部状态" },
  { value: "pending", label: "待开始" },
  { value: "in_progress", label: "进行中" },
  { value: "blocked", label: "阻塞中" },
  { value: "pending_review", label: "待验收" },
  { value: "completed", label: "已完成" },
  { value: "archived", label: "已归档" },
];

/** 七态徽章主题（与既有状态语义色保持一致）。 */
const STATUS_THEME: Record<
  TaskApiStatus,
  { color: string; bg: string; border: string }
> = {
  queued: {
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.22)",
  },
  pending: {
    color: "var(--color-neutral-600)",
    bg: "var(--color-neutral-100)",
    border: "var(--color-neutral-300)",
  },
  in_progress: {
    color: "var(--color-status-progress-text)",
    bg: "var(--color-status-progress-bg)",
    border: "var(--color-status-progress-border)",
  },
  blocked: {
    color: "var(--color-status-blocked-text)",
    bg: "var(--color-status-blocked-bg)",
    border: "var(--color-status-blocked-border)",
  },
  pending_review: {
    color: "var(--color-status-review-text)",
    bg: "var(--color-status-review-bg)",
    border: "var(--color-status-review-border)",
  },
  completed: {
    color: "var(--color-status-done-text)",
    bg: "var(--color-status-done-bg)",
    border: "var(--color-status-done-border)",
  },
  archived: {
    color: "var(--color-neutral-500)",
    bg: "var(--color-neutral-100)",
    border: "var(--color-neutral-200)",
  },
};

const PRIORITY_LABEL: Record<string, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};

/** 归一化历史/异构优先级值（旧数据里的 "normal" 视同中优先级），避免直接透出英文原值。 */
function normalizePriority(raw?: string | null): "high" | "medium" | "low" {
  if (raw === "high") return "high";
  if (raw === "low") return "low";
  return "medium";
}

function TaskStatusPill({ status }: { status: TaskApiStatus }) {
  const theme = STATUS_THEME[status] ?? STATUS_THEME.pending;
  const label = STATUS_LABEL[status] ?? status;
  return (
    <span
      data-testid="status-badge"
      data-status={label}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "2px 8px",
        borderRadius: radius.pill,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        fontSize: fontSize.xs,
        fontWeight: 600,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          backgroundColor: theme.color,
          flexShrink: 0,
        }}
      />
      {label}
    </span>
  );
}

function TaskRow({
  task,
  teamName,
  onOpen,
}: {
  task: TaskHistoryItem;
  teamName: string;
  onOpen: () => void;
}) {
  const priority = normalizePriority(task.priority);
  const priorityColor =
    priority === "high"
      ? "var(--color-danger-text)"
      : priority === "low"
        ? neutral[500]
        : "#D97706";
  return (
    <div
      data-testid="task-list-item"
      data-task-id={task.id}
      data-status={task.status}
      role="button"
      tabIndex={0}
      aria-label={`查看任务详情：${task.title}`}
      title="点击查看任务详情"
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        padding: space.md,
        borderRadius: radius.md,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        boxShadow: shadow.sm,
        minWidth: 0,
        cursor: "pointer",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: space.md,
          minWidth: 0,
        }}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: space.sm,
              minWidth: 0,
            }}
          >
            <span
              style={{
                fontSize: fontSize.md,
                fontWeight: 600,
                color: neutral[900],
                lineHeight: 1.5,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: "100%",
              }}
              title={task.title}
            >
              {task.title}
            </span>
            <TaskStatusPill status={task.status} />
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: priorityColor,
                backgroundColor: neutral[50],
                border: `1px solid ${neutral[100]}`,
                borderRadius: radius.pill,
                padding: "1px 7px",
                flexShrink: 0,
              }}
            >
              {PRIORITY_LABEL[priority] ?? priority}
            </span>
          </div>
          {task.description && (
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
              {task.description}
            </div>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="task-open-detail"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              flexShrink: 0,
              padding: `5px ${space.sm + 2}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[700],
              fontSize: fontSize.xs,
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              whiteSpace: "nowrap",
            }}
          >
            详情
          </button>
          {task.teamId && (
            <Link
              href={`/chat?c=${encodeURIComponent(`group:${task.teamId}`)}&task=${encodeURIComponent(task.id)}`}
              onClick={(e) => e.stopPropagation()}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                flexShrink: 0,
                padding: `5px ${space.sm + 2}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: "var(--color-accent-text)",
                fontSize: fontSize.xs,
                fontWeight: 600,
                textDecoration: "none",
                fontFamily: fontFamily.body,
                whiteSpace: "nowrap",
              }}
            >
              查看会话
              <Icon name="chevron-right" size={12} />
            </Link>
          )}
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: `${space.xs}px ${space.md}px`,
          paddingTop: space.sm,
          borderTop: `1px solid ${neutral[100]}`,
          fontSize: fontSize.xs,
          color: neutral[500],
        }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            color: neutral[700],
            fontWeight: 500,
          }}
        >
          <Icon name="teams" size={13} />
          {teamName}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <Icon name="triggers" size={12} />
          创建于 {formatDateTime(task.createdAt)}
        </span>
        {task.completedAt && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <Icon name="roles" size={12} />
            完成于 {formatDateTime(task.completedAt)}
          </span>
        )}
        {task.archivedAt && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <Icon name="audit" size={12} />
            归档于 {formatDateTime(task.archivedAt)}
          </span>
        )}
      </div>
    </div>
  );
}

type TaskCenterTabKey = "tasks" | "issues" | "docs";

export default function TasksHistoryPage() {
  const router = useRouter();
  const [tab, setTab] = useState<TaskCenterTabKey>("tasks");
  const [teamId, setTeamId] = useState("");
  const [status, setStatus] = useState("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [page, setPage] = useState(1);
  /** 任务详情抽屉的目标任务（点击任务卡片/「详情」打开，支持状态流转与验收）。 */
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);

  // 从 URL 预选：?teamId= 团队筛选、?tab=issues|docs 初始视图（旧链接兼容）。
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const tid = q.get("teamId");
    if (tid) setTeamId(tid);
    const urlTab = q.get("tab");
    if (urlTab === "issues" || urlTab === "docs" || urlTab === "tasks") {
      setTab(urlTab);
    }
    const urlTaskId = q.get("taskId");
    if (urlTaskId) setDetailTaskId(urlTaskId);
  }, []);

  const switchTab = (next: TaskCenterTabKey) => {
    if (next === tab) return;
    setTab(next);
    const q = new URLSearchParams(window.location.search);
    if (next === "tasks") q.delete("tab");
    else q.set("tab", next);
    const qs = q.toString();
    router.replace(`/tasks${qs ? `?${qs}` : ""}`, { scroll: false });
  };

  // 顶部 KPI 汇总（并行轻量 count 查询，pageSize=1 取 total）
  const tasksSummaryQuery = useQuery({
    queryKey: ["tasks", "task-center-summary"],
    queryFn: async () => {
      const [all, inProgress, pendingReview, completed] = await Promise.all([
        tasksApi.list({ page: 1, pageSize: 1 }),
        tasksApi.list({ status: "in_progress", page: 1, pageSize: 1 }),
        tasksApi.list({ status: "pending_review", page: 1, pageSize: 1 }),
        tasksApi.list({ status: "completed", page: 1, pageSize: 1 }),
      ]);
      return {
        all: all.total,
        inProgress: inProgress.total,
        pendingReview: pendingReview.total,
        completed: completed.total,
      };
    },
    enabled: tab === "tasks",
  });

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKeyword(keyword.trim()), 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    setPage(1);
  }, [teamId, status, debouncedKeyword]);

  const teamsQuery = useQuery({
    queryKey: ["teams", "task-history-filter"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: tab === "tasks",
  });
  const teams = useMemo(
    () => teamsQuery.data?.items ?? [],
    [teamsQuery.data],
  );
  const teamNameById = useMemo(
    () => new Map(teams.map((t) => [t.id, t.name])),
    [teams],
  );

  // URL 带入的 teamId 不在可见团队列表内时（无权限/已移除），回落到全部可见团队。
  useEffect(() => {
    if (!teamsQuery.data || !teamId) return;
    if (!teams.some((t) => t.id === teamId)) {
      setTeamId("");
    }
  }, [teamsQuery.data, teams, teamId]);

  const tasksQuery = useQuery({
    // 前缀 "tasks"：任务状态流转（TaskStatusActions）失效 ["tasks"] 时自动刷新列表
    queryKey: [
      "tasks",
      "history",
      teamId,
      status,
      debouncedKeyword,
      page,
    ],
    // 带 teamId 进入时先等可见团队列表加载并校验（避免对不可见团队发一次 403 请求）；非任务 Tab 不请求
    enabled: tab === "tasks" && (!teamId || !teamsQuery.isPending),
    queryFn: () =>
      tasksApi.list({
        teamId: teamId || undefined,
        status: status || undefined,
        keyword: debouncedKeyword || undefined,
        page,
        pageSize: PAGE_SIZE,
      }),
  });

  const items = tasksQuery.data?.items ?? [];
  const total = tasksQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const isFiltered = !!(teamId || status || debouncedKeyword);
  const summaryLoading = tasksSummaryQuery.isPending;

  return (
    <div style={{ flex: 1, minHeight: 0, position: "relative", display: "flex" }}>
    <div
      data-testid="tasks-history-root"
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: space.xl,
        ...baseFont,
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 1180,
          margin: "0 auto",
          display: "flex",
          flexDirection: "column",
          gap: space.lg,
        }}
      >
        {/* 任务中心统一页头 */}
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: space.md,
            flexWrap: "wrap",
          }}
        >
          <div>
            <div
              style={{
                fontSize: fontSize.xl,
                fontWeight: 700,
                color: neutral[900],
              }}
            >
              任务中心
            </div>
            <div
              style={{
                marginTop: 4,
                fontSize: fontSize.sm,
                color: neutral[500],
                lineHeight: 1.6,
              }}
            >
              任务 · Issue · 文档，跨团队协作总览
            </div>
          </div>
          <Link href="/tasks/new" style={primaryLinkStyle}>
            <Icon name="plus" size={14} />
            新建任务
          </Link>
        </div>

        {/* 首次使用引导（本地可关闭，三步串起环境 → 团队 → 任务） */}
        <OnboardingGuide />

        {/* 三视图 Tabs：任务 / Issue / 文档（合并为一个入口） */}
        <div
          role="tablist"
          aria-label="任务中心视图"
          data-testid="task-center-tabs"
          style={{
            display: "inline-flex",
            alignSelf: "flex-start",
            gap: 4,
            padding: 3,
            borderRadius: radius.md,
            backgroundColor: neutral[100],
            border: `1px solid ${neutral[200]}`,
          }}
        >
          {(
            [
              { key: "tasks", label: "任务", icon: "tasks" as const },
              { key: "issues", label: "Issue", icon: "issues" as const },
              { key: "docs", label: "文档", icon: "docs" as const },
            ] as const
          ).map((item) => {
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`task-center-tab-${item.key}`}
                data-active={active ? "true" : "false"}
                onClick={() => switchTab(item.key)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: `${space.sm - 2}px ${space.lg}px`,
                  border: "none",
                  borderRadius: radius.sm,
                  backgroundColor: active ? "var(--color-surface)" : "transparent",
                  color: active ? "var(--color-accent-text)" : neutral[500],
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  boxShadow: active ? shadow.sm : undefined,
                }}
              >
                <Icon name={item.icon} size={14} />
                {item.label}
              </button>
            );
          })}
        </div>

        {tab === "tasks" ? (
          <>
            {/* 任务汇总指标（统一走 MetricCard 规格） */}
            <div
              data-testid="task-center-task-summary"
              className="task-center-metrics"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                gap: space.md,
              }}
            >
              <MetricCard
                label="全部任务"
                value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : (tasksSummaryQuery.data?.all ?? 0)}
                hint="跨可见团队"
              />
              <MetricCard
                label="进行中"
                value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : (tasksSummaryQuery.data?.inProgress ?? 0)}
                hint="正在执行"
                valueColor="var(--color-primary)"
                dotColor="var(--color-primary)"
              />
              <MetricCard
                label="待验收"
                value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : (tasksSummaryQuery.data?.pendingReview ?? 0)}
                hint="等待验收确认"
                valueColor="#D97706"
                dotColor="#D97706"
              />
              <MetricCard
                label="已完成"
                value={summaryLoading ? <Skeleton width={36} height={22} radius={6} /> : (tasksSummaryQuery.data?.completed ?? 0)}
                hint="验收通过"
                valueColor="#059669"
                dotColor="#059669"
              />
            </div>

            {/* 筛选条 */}
            <div data-testid="task-center-task-toolbar" style={toolbarStyle}>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: fontSize.xs,
              color: neutral[500],
              flexShrink: 0,
            }}
          >
            团队
            <select
              data-testid="task-team-filter"
              value={teamId}
              onChange={(e) => setTeamId(e.target.value)}
              disabled={teamsQuery.isPending}
              style={{ ...selectInputStyle, maxWidth: 220 }}
              aria-label="按团队筛选"
            >
              <option value="">
                {teamsQuery.isPending ? "团队加载中…" : "全部可见团队"}
              </option>
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>

          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: fontSize.xs,
              color: neutral[500],
              flexShrink: 0,
            }}
          >
            状态
            <select
              data-testid="task-status-filter"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              style={{ ...selectInputStyle, maxWidth: 160 }}
              aria-label="按状态筛选"
            >
              {STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              flex: "1 1 200px",
              minWidth: 160,
            }}
          >
            <span
              style={{
                position: "absolute",
                left: 9,
                display: "inline-flex",
                color: neutral[400],
                pointerEvents: "none",
              }}
            >
              <Icon name="search" size={14} />
            </span>
            <input
              data-testid="task-keyword-search"
              type="search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索任务标题…"
              aria-label="搜索任务标题"
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: `6px ${space.md}px 6px 30px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: neutral[50],
                color: neutral[800],
                fontSize: fontSize.sm,
                fontFamily: fontFamily.body,
              }}
            />
          </div>

          <button
            type="button"
            data-testid="tasks-history-refresh"
            disabled={tasksQuery.isFetching}
            onClick={() => void tasksQuery.refetch()}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: `6px ${space.md}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.xs,
              fontWeight: 500,
              cursor: tasksQuery.isFetching ? "default" : "pointer",
              opacity: tasksQuery.isFetching ? 0.6 : 1,
              fontFamily: fontFamily.body,
              flexShrink: 0,
            }}
          >
            <Icon name="refresh" size={13} />
            {tasksQuery.isFetching ? "刷新中…" : "刷新"}
          </button>
        </div>

        {/* 列表状态 */}
        {tasksQuery.isPending ? (
          <div
            data-testid="tasks-loading"
            aria-busy="true"
            aria-label="任务列表加载中"
            style={{ display: "flex", flexDirection: "column", gap: 10 }}
          >
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: space.sm,
                  padding: space.md,
                  borderRadius: radius.md,
                  backgroundColor: "var(--color-surface)",
                  border: `1px solid ${neutral[200]}`,
                  boxShadow: shadow.sm,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                  <Skeleton width="34%" height={14} />
                  <Skeleton width={48} height={18} radius={999} />
                  <Skeleton width={54} height={18} radius={999} />
                </div>
                <Skeleton width="92%" height={11} />
                <Skeleton width="64%" height={11} />
              </div>
            ))}
          </div>
        ) : tasksQuery.isError ? (
          <div
            data-testid="tasks-history-error"
            role="alert"
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: space.md,
              padding: space.xl,
              borderRadius: radius.lg,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
            }}
          >
            <div style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>
              {isApiError(tasksQuery.error)
                ? tasksQuery.error.message
                : "加载任务列表失败，请重试"}
            </div>
            <button
              type="button"
              onClick={() => void tasksQuery.refetch()}
              style={secondaryButtonStyle}
            >
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            title={isFiltered ? "没有符合条件的任务" : "暂无任务"}
            description={
              isFiltered
                ? "可以尝试切换团队或状态，或清空搜索关键词。"
                : "创建任务后，任务列表会显示在这里。"
            }
            action={
              isFiltered ? (
                <button
                  type="button"
                  onClick={() => {
                    setTeamId("");
                    setStatus("");
                    setKeyword("");
                  }}
                  style={secondaryButtonStyle}
                >
                  清空筛选
                </button>
              ) : (
                <Link href="/tasks/new" style={primaryLinkStyle}>
                  新建任务
                </Link>
              )
            }
          />
        ) : (
          <>
            <div
              data-testid="team-task-count-summary"
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                fontSize: fontSize.xs,
                color: neutral[500],
              }}
            >
              <Icon name="file-text" size={13} />
              共 {total} 个任务
              {tasksQuery.isFetching ? " · 刷新中…" : ""}
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              {items.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  onOpen={() => setDetailTaskId(task.id)}
                  teamName={
                    task.teamId
                      ? (teamNameById.get(task.teamId) ?? "已删除 / 不可见团队")
                      : "未归属团队"
                  }
                />
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <Pagination
                page={page}
                totalPages={totalPages}
                onPageChange={setPage}
                dataTestId="tasks-history-pagination"
              />
            </div>
          </>
        )}
          </>
        ) : tab === "issues" ? (
          <TaskCenterIssuesTab />
        ) : (
          <TaskCenterDocsTab />
        )}
      </div>
    </div>
    <TaskDetailDrawer
      taskId={detailTaskId}
      onClose={() => setDetailTaskId(null)}
    />
    </div>
  );
}
