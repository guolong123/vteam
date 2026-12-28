"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { useState } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { hasPermission } from "@/lib/permissions";
import { teamsApi, type TeamDto } from "@/src/api/teams";
import { fetchAllAvailableModels } from "@/src/api/models";
import { useSSE } from "@/hooks/use-sse";
import { STATUS_LABEL } from "@/src/types/task-status";
import {
  AgentAvatar,
  ConfirmDialog,
  SearchableSelect,
} from "@/src/components/ui";
import { TaskStatusActions } from "@/src/components/tasks/task-status-actions";
import { TriggerDetailModal } from "@/src/components/teams/TriggerDetailModal";
import {
  triggerMechanismLabel,
  triggerRecipient,
  triggerScheduleText,
  type TriggerMechanism,
} from "@/src/components/teams/trigger-display";
import { TeamMemoriesTab } from "@/src/components/teams/TeamMemoriesTab";
import { TeamStatsTab } from "@/src/components/teams/TeamStatsTab";
import { TeamMembersTab } from "@/src/components/teams/TeamMembersTab";
import {
  type RoleKey,
  ROLE_KEYS,
  roles,
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";
import type {
  TaskDetail,
  TaskApiStatus,
  ArtifactItem,
  TaskArtifactFilterState,
  TaskIssueItem,
  TaskIssueFilterState,
} from "@/src/components/tasks/task-detail-types";
import {
  ARTIFACT_TYPE_THEME,
  ARTIFACT_TYPE_LABEL,
  DEFAULT_TASK_ARTIFACT_FILTERS,
  DEFAULT_TASK_ISSUE_FILTERS,
  ISSUE_PRIORITY_BADGE,
  ISSUE_STATUS_BADGE,
} from "@/src/components/tasks/task-detail-types";
import { formatDateOnly } from "@/lib/datetime-format";
import {
  PanelIcon,
  PanelCard,
  PanelGroup,
  PanelSectionHeader,
  panelTabStyle,
  panelTabBarStyle,
  type PanelIconName,
} from "@/src/components/teams/panel-ui";

/* ------------------------------------------------------------------ */
/* 团队任务列表卡片（任务 Tab · 状态子页；并行化替代原团队队列卡）          */
/* ------------------------------------------------------------------ */

interface TeamTaskListItem {
  id: string;
  title: string;
  status: TaskApiStatus;
  createdAt: string;
  startedAt?: string | null;
  pendingReviewAt?: string | null;
  completedAt?: string | null;
}

/** 列表排序：活跃态在前（各自按相关时间倒序），完成/退役 queued /归档沉底。 */
function sortTeamTaskItems(items: TeamTaskListItem[]): TeamTaskListItem[] {
  const rank: Record<string, number> = {
    in_progress: 0,
    blocked: 1,
    pending_review: 2,
    pending: 3,
    completed: 4,
    queued: 4,
    archived: 5,
  };
  const ts = (t: TeamTaskListItem) =>
    new Date(
      (t.status === "pending_review" ? t.pendingReviewAt : t.startedAt) ??
        t.createdAt,
    ).getTime();
  return items.slice().sort((a, b) => {
    const ra = rank[a.status] ?? 4;
    const rb = rank[b.status] ?? 4;
    if (ra !== rb) return ra - rb;
    return ts(b) - ts(a);
  });
}

/** 状态徽标主题（teal 描边=活跃执行，对齐会话页顶栏「进行中」胶囊）。 */
const TEAM_TASK_STATUS_THEME: Record<
  TaskApiStatus,
  { color: string; bg: string; border: string }
> = {
  in_progress: {
    color: "#0D9488",
    bg: "rgba(13,148,136,0.08)",
    border: "rgba(13,148,136,0.28)",
  },
  blocked: {
    color: "var(--color-danger-text)",
    bg: "rgba(239,68,68,0.08)",
    border: "rgba(239,68,68,0.22)",
  },
  pending_review: {
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.22)",
  },
  pending: { color: neutral[600], bg: neutral[100], border: neutral[300] },
  completed: {
    color: "var(--color-success-text)",
    bg: "rgba(5,150,105,0.08)",
    border: "rgba(5,150,105,0.22)",
  },
  queued: {
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.22)",
  },
  archived: { color: neutral[400], bg: neutral[100], border: neutral[200] },
};

/** 活跃行呼吸点 keyframes（与顶栏胶囊一致的存在感信号；模块级一次注入）。 */
const TEAM_TASK_BREATHE_STYLE = (
  <style>{`@keyframes team-task-breathe { 0%,100%{opacity:.25} 50%{opacity:1} }`}</style>
);

/** task.status.changed 高频广播合并：按团队 1s 尾沿失效，避免风暴式重取。 */
const taskStatusInvalidateTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function invalidateTeamTaskCachesDebounced(
  queryClient: QueryClient,
  teamId: string,
): void {
  const existing = taskStatusInvalidateTimers.get(teamId);
  if (existing) clearTimeout(existing);
  taskStatusInvalidateTimers.set(
    teamId,
    setTimeout(() => {
      taskStatusInvalidateTimers.delete(teamId);
      queryClient.invalidateQueries({ queryKey: ["team-tasks", teamId] });
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    }, 1000),
  );
}

export function TeamTaskListCard({
  team,
  selectedTaskId,
  onSelectTask,
  onOpenTaskDetail,
}: {
  team: TeamDto | null | undefined;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenTaskDetail?: (taskId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const teamId = team?.id ?? "";

  /** 与 teams/[id]/tasks/page.tsx 共用同一 query key，缓存互通。 */
  const tasksQuery = useQuery({
    queryKey: ["team-tasks", teamId],
    queryFn: () =>
      api.get<{ items: TeamTaskListItem[] }>("/tasks", {
        query: { teamId, page: 1, pageSize: 100 },
      }),
    enabled: !!teamId,
  });

  // SSE 驱动刷新：task.status.changed 全局广播 → 失效团队任务列表 + 团队活跃计数
  useSSE({
    scope: "global",
    enabled: !!teamId,
    onEvent: (ev) => {
      if (ev.type === "task.status.changed") {
        invalidateTeamTaskCachesDebounced(queryClient, teamId);
      }
    },
  });

  /** 行内快捷动作：pending→start / pending_review→accept+reject（对齐 TaskStatusActions 端点）。 */
  const quickActionMutation = useMutation({
    mutationFn: ({
      taskId,
      action,
    }: {
      taskId: string;
      action: "start" | "accept" | "reject";
    }) => api.post(`/tasks/${taskId}/${action}`),
    onError: (err) => {
      // TEAM_PARALLEL_LIMIT 409：服务端 message 已附上限文案（"并行任务数已达上限 N"）
      setActionError(isApiError(err) ? err.message : "操作失败，请稍后重试");
    },
    onSuccess: () => setActionError(null),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["team-tasks", teamId] });
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    },
  });

  /** 删除确认目标（null = 弹窗关闭）。 */
  const [deleteTarget, setDeleteTarget] = useState<TeamTaskListItem | null>(
    null,
  );

  /**
   * 硬删任务：服务端在同一事务内级联清理产出物、消息、Issue、记忆、会话等
   * 任务级数据（并解绑私聊频道、清空团队当前任务指针），不可恢复。
   */
  const deleteMutation = useMutation({
    mutationFn: (taskId: string) =>
      api.delete<{ deleted: true; id: string }>(`/tasks/${taskId}`),
    onSuccess: () => {
      setActionError(null);
      setDeleteTarget(null);
    },
    onError: (err) => {
      setDeleteTarget(null);
      setActionError(isApiError(err) ? err.message : "删除失败，请稍后重试");
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["team-tasks", teamId] });
      queryClient.invalidateQueries({ queryKey: ["team", teamId] });
    },
  });

  const rows = (() => {
    const items = tasksQuery.data?.items ?? [];
    const archived = items.filter((t) => t.status === "archived");
    return sortTeamTaskItems([
      ...items.filter((t) => t.status !== "archived"),
      ...archived.slice(0, 3),
    ]);
  })();

  return (
    <div
      data-testid="team-task-list-card"
      style={{
        position: "relative",
        padding: "10px",
        borderRadius: radius.lg,
        backgroundColor: neutral[50],
        border: `1px solid ${neutral[100]}`,
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
      }}
    >
      {TEAM_TASK_BREATHE_STYLE}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          minWidth: 0,
        }}
      >
        <PanelSectionHeader icon="task" title="团队任务" />
        <span
          style={{
            fontSize: 10.5,
            color: neutral[500],
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            textAlign: "right",
          }}
        >
          {rows.length} 个 · 点击行切换聚焦
        </span>
      </div>
      {tasksQuery.isPending ? (
        <div
          style={{
            fontSize: fontSize.xs,
            color: neutral[400],
            padding: `${space.md}px`,
            textAlign: "center",
          }}
        >
          加载中…
        </div>
      ) : tasksQuery.isError ? (
        <div
          data-testid="team-task-list-error"
          role="alert"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            padding: `${space.sm}px`,
            textAlign: "center",
          }}
        >
          {isApiError(tasksQuery.error)
            ? tasksQuery.error.message
            : "任务列表加载失败"}
        </div>
      ) : rows.length === 0 ? (
        <div
          data-testid="team-task-list-empty"
          style={{
            fontSize: fontSize.xs,
            color: neutral[400],
            padding: `${space.md}px`,
            border: `1px dashed ${neutral[200]}`,
            borderRadius: radius.sm,
            textAlign: "center",
          }}
        >
          暂无任务
        </div>
      ) : (
        <div
          style={{ display: "flex", flexDirection: "column", gap: space.xs }}
        >
          {rows.map((row) => {
            const theme =
              TEAM_TASK_STATUS_THEME[row.status] ??
              TEAM_TASK_STATUS_THEME.pending;
            const isActiveStatus =
              row.status === "in_progress" || row.status === "blocked";
            const selected = row.id === selectedTaskId;
            const meta = [
              `创建于 ${formatDateOnly(row.createdAt)}`,
              row.completedAt
                ? `完成于 ${formatDateOnly(row.completedAt)}`
                : row.pendingReviewAt
                  ? `提交于 ${formatDateOnly(row.pendingReviewAt)}`
                  : row.startedAt
                    ? `开始于 ${formatDateOnly(row.startedAt)}`
                    : null,
            ].filter(Boolean) as string[];
            return (
              <div
                key={row.id}
                data-testid="team-task-item"
                data-task-id={row.id}
                data-status={row.status}
                data-selected={selected ? "true" : "false"}
                onClick={() =>
                  isActiveStatus && onOpenTaskDetail
                    ? onOpenTaskDetail(row.id)
                    : onSelectTask?.(row.id)
                }
                style={{
                  // 两行自适应：①状态徽标+标题（标题单行省略）②元信息+行内快捷操作。
                  // 面板默认仅 300px 宽，单行排布时固定子项（徽标42+按钮100+时间174+gaps≈340px）
                  // 必然超出可用宽度，会把标题挤成 0 宽、把「✓ 当前聚焦」压成竖排并让时间戳溢出卡片。
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "stretch",
                  gap: 2,
                  padding: `${space.sm - 2}px ${space.sm}px`,
                  borderRadius: radius.sm,
                  backgroundColor: isActiveStatus
                    ? "rgba(13,148,136,0.06)"
                    : selected
                      ? "rgba(13,148,136,0.10)"
                      : "var(--color-surface)",
                  border: `1px solid ${
                    isActiveStatus
                      ? "rgba(13,148,136,0.28)"
                      : selected
                        ? "rgba(13,148,136,0.22)"
                        : neutral[200]
                  }`,
                  cursor:
                    onOpenTaskDetail || onSelectTask ? "pointer" : "default",
                  minWidth: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.xs,
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      fontSize: 10,
                      color: theme.color,
                      backgroundColor: theme.bg,
                      border: `1px solid ${theme.border}`,
                      borderRadius: radius.pill,
                      padding: "0 5px",
                      fontWeight: 600,
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {STATUS_LABEL[row.status]}
                  </span>
                  {isActiveStatus && (
                    <span
                      aria-hidden
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        flexShrink: 0,
                        backgroundColor:
                          row.status === "blocked"
                            ? "var(--color-danger-text)"
                            : "#10B981",
                        animation:
                          "team-task-breathe 1.6s ease-in-out infinite",
                      }}
                    />
                  )}
                  <span
                    title={row.title}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: fontSize.xs,
                      color: neutral[700],
                      fontWeight: 500,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {row.title}
                  </span>
                  {selected && (
                    <span
                      title="当前聚焦任务"
                      aria-label="当前聚焦任务"
                      style={{
                        flexShrink: 0,
                        fontSize: 11,
                        lineHeight: 1,
                        color: "#0D9488",
                        fontWeight: 700,
                      }}
                    >
                      ✓
                    </span>
                  )}
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: `${space.xs}px ${space.sm}px`,
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      fontSize: 10,
                      color: neutral[400],
                      // 元信息先让步（basis 0 → 省略号），行内快捷按钮保持同一行且完整可点。
                      flex: "1 1 0",
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {meta.join(" · ")}
                  </span>
                  {row.status === "pending" && (
                    <button
                      type="button"
                      data-testid="team-task-start"
                      disabled={quickActionMutation.isPending}
                      onClick={(e) => {
                        e.stopPropagation();
                        setActionError(null);
                        quickActionMutation.mutate({
                          taskId: row.id,
                          action: "start",
                        });
                      }}
                      style={{
                        padding: "2px 8px",
                        borderRadius: radius.pill,
                        border: "none",
                        backgroundColor: "#0D9488",
                        color: "#FFF",
                        fontSize: 10,
                        fontWeight: 600,
                        cursor: quickActionMutation.isPending
                          ? "default"
                          : "pointer",
                        opacity: quickActionMutation.isPending ? 0.6 : 1,
                        fontFamily: fontFamily.body,
                        flexShrink: 0,
                      }}
                    >
                      {quickActionMutation.isPending &&
                      quickActionMutation.variables?.taskId === row.id
                        ? "启动中…"
                        : "开始"}
                    </button>
                  )}
                  {row.status === "pending_review" && (
                    <span
                      style={{
                        display: "inline-flex",
                        gap: space.xs,
                        flexShrink: 0,
                      }}
                    >
                      <button
                        type="button"
                        data-testid="team-task-accept"
                        disabled={quickActionMutation.isPending}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionError(null);
                          quickActionMutation.mutate({
                            taskId: row.id,
                            action: "accept",
                          });
                        }}
                        style={{
                          padding: "2px 8px",
                          borderRadius: radius.pill,
                          border: "1px solid rgba(5,150,105,0.28)",
                          backgroundColor: "rgba(5,150,105,0.08)",
                          color: "var(--color-success-text)",
                          fontSize: 10,
                          fontWeight: 600,
                          cursor: quickActionMutation.isPending
                            ? "default"
                            : "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        验收通过
                      </button>
                      <button
                        type="button"
                        data-testid="team-task-reject"
                        disabled={quickActionMutation.isPending}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionError(null);
                          quickActionMutation.mutate({
                            taskId: row.id,
                            action: "reject",
                          });
                        }}
                        style={{
                          padding: "2px 8px",
                          borderRadius: radius.pill,
                          border: "1px solid rgba(245,158,11,0.28)",
                          backgroundColor: "rgba(245,158,11,0.08)",
                          color: "#D97706",
                          fontSize: 10,
                          fontWeight: 600,
                          cursor: quickActionMutation.isPending
                            ? "default"
                            : "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        驳回
                      </button>
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid="team-task-delete"
                    disabled={deleteMutation.isPending}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActionError(null);
                      setDeleteTarget(row);
                    }}
                    style={{
                      padding: "2px 8px",
                      borderRadius: radius.pill,
                      border: "1px solid rgba(239,68,68,0.28)",
                      backgroundColor: "rgba(239,68,68,0.08)",
                      color: "var(--color-danger-text)",
                      fontSize: 10,
                      fontWeight: 600,
                      cursor: deleteMutation.isPending ? "default" : "pointer",
                      fontFamily: fontFamily.body,
                      flexShrink: 0,
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={deleteTarget !== null}
        testid="confirm-task-delete"
        title="删除任务？"
        description={`「${deleteTarget?.title ?? ""}」删除后，任务关联的产出物、消息、Issue、记忆、会话等数据会一并删除，且不可恢复。`}
        confirmLabel="确认删除"
        submitting={deleteMutation.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
      />
      {actionError && (
        <div
          data-testid="team-task-action-error"
          role="alert"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            backgroundColor: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.14)",
            borderRadius: radius.sm,
            padding: `${space.xs}px ${space.sm}px`,
          }}
        >
          {actionError}
        </div>
      )}
    </div>
  );
}

/**
 * 子 Tab 任务筛选下拉（计划/产出/触发头部右侧）：换绑聚焦任务——与会话页
 * `?task=` 参数共用同一状态源，切换后所有子 Tab 同步。
 */
function TaskPickerSelect({
  team,
  selectedTaskId,
  onSelectTask,
  testid,
}: {
  team: TeamDto | null | undefined;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  testid: string;
}) {
  const teamId = team?.id ?? "";
  const tasksQuery = useQuery({
    queryKey: ["team-tasks", teamId],
    queryFn: () =>
      api.get<{ items: TeamTaskListItem[] }>("/tasks", {
        query: { teamId, page: 1, pageSize: 100 },
      }),
    enabled: !!teamId,
  });
  const interactive = !!onSelectTask && !!teamId;
  const options = (() => {
    const items = tasksQuery.data?.items ?? [];
    const activeFirst = sortTeamTaskItems(items).filter(
      (t) => t.status !== "completed" && t.status !== "archived",
    );
    const recentDone = items
      .filter((t) => t.status === "completed")
      .sort(
        (a, b) =>
          new Date(b.completedAt ?? b.createdAt).getTime() -
          new Date(a.completedAt ?? a.createdAt).getTime(),
      )
      .slice(0, 5);
    const merged = [...activeFirst, ...recentDone];
    if (selectedTaskId && !merged.some((t) => t.id === selectedTaskId)) {
      const sel = items.find((t) => t.id === selectedTaskId);
      if (sel) merged.push(sel);
    }
    return merged;
  })();
  return (
    <select
      data-testid={testid}
      aria-label="切换单一任务（所有子 Tab 同步）"
      value={selectedTaskId ?? ""}
      disabled={!interactive}
      onChange={(e) => {
        if (e.target.value) onSelectTask?.(e.target.value);
      }}
      style={{
        maxWidth: 200,
        fontSize: fontSize.xs,
        color: neutral[700],
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.md,
        padding: "2px 6px",
        cursor: interactive ? "pointer" : "not-allowed",
        fontFamily: fontFamily.body,
      }}
    >
      {!selectedTaskId && <option value="">未指定（显示兜底任务）</option>}
      {options.length === 0 && selectedTaskId != null && (
        <option value="">暂无任务</option>
      )}
      {options.map((t) => (
        <option key={t.id} value={t.id}>
          [{STATUS_LABEL[t.status]}] {t.title}
        </option>
      ))}
    </select>
  );
}

/* ------------------------------------------------------------------ */
/* 团队记忆卡片                                                         */
/* ------------------------------------------------------------------ */
export function TeamMemoryCard({
  team,
  onToggleReuse,
  pending,
  error,
  taskResetAfterComplete,
}: {
  team: TeamDto | null | undefined;
  onToggleReuse?: (next: boolean) => void;
  pending?: boolean;
  error?: string | null;
  /** 任务级覆盖（resetAfterComplete=true=本任务完成后强制重置，与团队级 reuseSession 语义相反；false/null 不展示）。 */
  taskResetAfterComplete?: boolean | null;
}) {
  if (!team) return null;
  const reuse = !!team.reuseSession;
  const interactive = !!onToggleReuse;
  return (
    <PanelCard
      testid="team-memory-card"
      style={{
        padding: "8px 9px",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <PanelSectionHeader icon="memory" title="记忆开关" />
        <span
          style={{
            fontSize: 10,
            color: reuse ? "var(--color-accent-text)" : "#D97706",
            backgroundColor: reuse
              ? "var(--color-accent-soft)"
              : "rgba(245,158,11,0.10)",
            border: `1px solid ${reuse ? "color-mix(in srgb, var(--color-primary) 22%, transparent)" : "rgba(245,158,11,0.22)"}`,
            padding: "1px 6px",
            borderRadius: radius.pill,
            fontWeight: 600,
            flexShrink: 0,
          }}
        >
          {reuse ? "默认保留" : "每任务新会话"}
        </span>
      </div>
      <div
        data-testid="reuse-explain"
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 6,
          fontSize: fontSize.xs,
          color: neutral[500],
          lineHeight: 1.6,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[100]}`,
          borderRadius: radius.md,
          padding: `6px 8px`,
        }}
      >
        <span
          style={{ display: "inline-flex", color: neutral[500], marginTop: 2 }}
        >
          <PanelIcon name="info" size={12} />
        </span>
        <span>
          {reuse ? (
            <>
              <span
                style={{ fontWeight: 600, color: "var(--color-accent-text)" }}
              >
                团队默认保留
              </span>
              ：会话跨任务复用，上下文与历史延续。
            </>
          ) : (
            <>
              <span style={{ fontWeight: 600, color: "#D97706" }}>
                团队每任务新会话
              </span>
              ：每任务独立会话，历史隔离。
            </>
          )}
        </span>
      </div>
      {interactive && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingTop: 2,
          }}
        >
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            会话复用（团队默认）
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={reuse}
            aria-label="会话复用"
            tabIndex={0}
            disabled={pending}
            onClick={() => onToggleReuse?.(!reuse)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onToggleReuse?.(!reuse);
              }
            }}
            style={{
              width: 36,
              height: 20,
              borderRadius: 10,
              backgroundColor: reuse ? "#0D9488" : neutral[300],
              position: "relative",
              cursor: pending ? "default" : "pointer",
              border: "none",
              padding: 0,
              flexShrink: 0,
              opacity: pending ? 0.6 : 1,
            }}
          >
            <span
              aria-hidden
              style={{
                position: "absolute",
                top: 2,
                left: reuse ? 18 : 2,
                width: 16,
                height: 16,
                borderRadius: "50%",
                backgroundColor: "#FFF",
                transition: "left .2s",
              }}
            />
          </button>
        </div>
      )}
      {taskResetAfterComplete === true && (
        <div
          data-testid="task-reset-override"
          style={{
            fontSize: fontSize.xs,
            color: "#D97706",
            lineHeight: 1.6,
            backgroundColor: "rgba(245,158,11,0.08)",
            border: "1px solid rgba(245,158,11,0.22)",
            borderRadius: radius.md,
            padding: `6px 8px`,
          }}
        >
          <span style={{ fontWeight: 600 }}>
            任务级：完成后重置（覆盖团队默认）
          </span>
          ：本任务完成后强制开新会话；团队级「复用」指跨任务不重置，两者语义相反。
        </div>
      )}
      {error && (
        <span
          role="alert"
          style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)" }}
        >
          {error}
        </span>
      )}
    </PanelCard>
  );
}

/* ------------------------------------------------------------------ */
/* 团队子 Tab                                                          */
/* ------------------------------------------------------------------ */
type TeamSubTab = "overview" | "members" | "channels" | "memories" | "stats";

/** 角色字符串 → RoleKey（团队成员的角色在 m.agent.role，非法值归一 developer） */
function toRoleKey(role: string | null | undefined): RoleKey {
  return role && (ROLE_KEYS as readonly string[]).includes(role)
    ? (role as RoleKey)
    : "developer";
}

/** 渠道绑定卡片（消息 / 通知通用：已绑定列表 + 可选渠道勾选 + 保存 + 新增入口） */
function ChannelBindingCard({
  teamId,
  kind,
  title,
  hint,
  managePath,
}: {
  teamId: string;
  kind: "message" | "notification";
  title: string;
  hint: string;
  managePath: string;
}) {
  const queryClient = useQueryClient();
  const listKey =
    kind === "message"
      ? ["team", teamId, "message-channels"]
      : ["team", teamId, "notification-channels"];
  const allKey =
    kind === "message" ? ["message-channels"] : ["notification-channels"];
  const path =
    kind === "message" ? "message-channels" : "notification-channels";
  const idField =
    kind === "message" ? "messageChannelIds" : "notificationChannelIds";

  const allQuery = useQuery({
    queryKey: allKey,
    queryFn: () => api.get<any[]>(`/${path}`),
  });
  const boundQuery = useQuery({
    queryKey: listKey,
    queryFn: () => api.get<any[]>(`/teams/${teamId}/${path}`),
  });

  const [selected, setSelected] = useState<string[] | null>(null);
  const [pendingIds, setPendingIds] = useState<string[] | null>(null);
  const [conflictText, setConflictText] = useState<string | null>(null);
  const boundIds = (boundQuery.data ?? []).map((c: any) => c.id);
  const current = selected ?? boundIds;

  const doSave = (ids: string[], replaceExisting: boolean) =>
    api.post(`/teams/${teamId}/${path}`, { [idField]: ids, replaceExisting });

  const saveMutation = useMutation({
    mutationFn: (v: { ids: string[]; replaceExisting: boolean }) =>
      doSave(v.ids, v.replaceExisting),
    onSuccess: () => {
      setSelected(null);
      setPendingIds(null);
      setConflictText(null);
      queryClient.invalidateQueries({ queryKey: listKey });
    },
    onError: (err, v) => {
      // 409 = 渠道已被其他团队绑定：不静默抢占，交确认框，用户确认后带 replaceExisting 重提。
      if (
        !isApiError(err) ||
        err.status !== 409 ||
        err.code !== "CHANNEL_ALREADY_BOUND"
      )
        return;
      const conflicts = (
        err.details as
          { conflicts?: Array<{ teamNames: string[] }> } | undefined
      )?.conflicts;
      setPendingIds(v.ids);
      setConflictText(
        conflicts?.flatMap((c) => c.teamNames).join("、") ?? "其他团队",
      );
    },
  });

  const all = allQuery.data ?? [];
  const dirty =
    selected !== null &&
    JSON.stringify([...selected].sort()) !==
      JSON.stringify([...boundIds].sort());

  return (
    <PanelCard
      style={{
        padding: space.md,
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
          gap: space.sm,
        }}
      >
        <PanelSectionHeader
          icon={kind === "message" ? "message" : "bell"}
          title={title}
        />
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 600,
            color:
              current.length > 0 ? "var(--color-accent-text)" : neutral[500],
            backgroundColor:
              current.length > 0 ? "var(--color-accent-soft)" : neutral[100],
            border: `1px solid ${current.length > 0 ? "color-mix(in srgb, var(--color-primary) 22%, transparent)" : neutral[200]}`,
            padding: "1px 7px",
            borderRadius: radius.pill,
            flexShrink: 0,
          }}
        >
          {current.length} 个已绑定
        </span>
      </div>
      <div style={{ fontSize: 11, color: neutral[500], lineHeight: 1.5 }}>
        {hint}
      </div>

      {allQuery.isPending ? (
        <div
          style={{
            fontSize: fontSize.xs,
            color: neutral[500],
            padding: space.md,
            borderRadius: radius.md,
            backgroundColor: neutral[50],
            border: `1px solid ${neutral[100]}`,
          }}
        >
          加载中…
        </div>
      ) : allQuery.isError ? (
        <div
          data-testid="channel-list-error"
          role="alert"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            backgroundColor: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.14)",
            borderRadius: radius.md,
            padding: `${space.sm}px ${space.md}px`,
          }}
        >
          {isApiError(allQuery.error)
            ? allQuery.error.message
            : "渠道列表加载失败"}
        </div>
      ) : all.length === 0 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            fontSize: fontSize.xs,
            color: neutral[500],
            padding: space.md,
            border: `1px dashed ${neutral[200]}`,
            borderRadius: radius.md,
            backgroundColor: neutral[50],
            textAlign: "center",
          }}
        >
          <PanelIcon name="channel" size={14} />
          暂无可用渠道
        </div>
      ) : (
        <PanelGroup style={{ padding: 6, gap: 6 }}>
          {all.map((ch: any) => (
            <label
              key={ch.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `7px 9px`,
                borderRadius: radius.md,
                cursor: "pointer",
                border: `1px solid ${current.includes(ch.id) ? "color-mix(in srgb, var(--color-primary) 28%, transparent)" : neutral[200]}`,
                backgroundColor: current.includes(ch.id)
                  ? "color-mix(in srgb, var(--color-primary) 6%, var(--color-surface))"
                  : "var(--color-surface)",
              }}
            >
              <input
                type="checkbox"
                checked={current.includes(ch.id)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked
                      ? [...current, ch.id]
                      : current.filter((x) => x !== ch.id),
                  )
                }
                style={{
                  width: 16,
                  height: 16,
                  accentColor: "#0D9488",
                  flexShrink: 0,
                }}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: neutral[800],
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {ch.name}
                </span>
                <span style={{ fontSize: 10.5, color: neutral[500] }}>
                  {ch.type}
                  {ch.enabled === false ? " · 已停用" : ""}
                </span>
              </span>
            </label>
          ))}
        </PanelGroup>
      )}

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          marginTop: space.xs,
        }}
      >
        <button
          type="button"
          disabled={!dirty || saveMutation.isPending}
          onClick={() =>
            saveMutation.mutate({ ids: current, replaceExisting: false })
          }
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            padding: `6px ${space.md}px`,
            borderRadius: radius.md,
            border: "none",
            backgroundColor: dirty ? "var(--color-primary)" : neutral[200],
            color: dirty ? "#FFF" : neutral[500],
            fontSize: fontSize.xs,
            fontWeight: 600,
            cursor: dirty && !saveMutation.isPending ? "pointer" : "default",
            fontFamily: fontFamily.body,
          }}
        >
          <PanelIcon name="save" size={12} />
          {saveMutation.isPending ? "保存中…" : "保存绑定"}
        </button>
        <button
          type="button"
          onClick={() => (window.location.href = managePath)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: fontSize.xs,
            color: "var(--color-accent-text)",
            background: "none",
            border: "none",
            cursor: "pointer",
            fontFamily: fontFamily.body,
            marginLeft: "auto",
          }}
        >
          新增 / 管理渠道
          <PanelIcon name="chevronRight" size={12} />
        </button>
        {saveMutation.isError && (
          <span
            role="alert"
            style={{ fontSize: fontSize.xs, color: "var(--color-danger-text)" }}
          >
            保存失败
          </span>
        )}
      </div>

      <ConfirmDialog
        open={pendingIds !== null}
        testid="channel-rebind-confirm"
        danger
        title="渠道已被其他团队绑定"
        description={
          conflictText
            ? `该渠道当前绑定在团队「${conflictText}」。继续将取消原有群聊绑定并转移到本团队——注意：同一条外部消息会在每个绑定团队各触发一次会话，渠道被多团队共用会导致重复回复。`
            : "继续将取消原有群聊绑定并转移到本团队。"
        }
        confirmLabel="取消原绑定并绑定到本团队"
        pendingLabel="绑定中…"
        submitting={saveMutation.isPending}
        onClose={() => {
          if (!saveMutation.isPending) {
            setPendingIds(null);
            setConflictText(null);
          }
        }}
        onConfirm={() => {
          if (pendingIds)
            saveMutation.mutate({ ids: pendingIds, replaceExisting: true });
        }}
      />
    </PanelCard>
  );
}

function TeamSubTabs({
  team,
  task,
  onToggleManagedMode,
  subTab: controlledSubTab,
  onSubTabChange,
  organizeMode,
  onOrganizeModeChange,
}: {
  team: any;
  task?: any;
  onToggleManagedMode: (v: boolean) => void;
  subTab?: TeamSubTab;
  onSubTabChange?: (t: TeamSubTab) => void;
  organizeMode?: boolean;
  onOrganizeModeChange?: (next: boolean) => void;
}) {
  const [innerSubTab, setInnerSubTab] = useState<TeamSubTab>("overview");
  const subTab = controlledSubTab ?? innerSubTab;
  const setSubTab = onSubTabChange ?? setInnerSubTab;
  const queryClient = useQueryClient();
  const [settingNotice, setSettingNotice] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const reuseMutation = useMutation({
    mutationFn: (next: boolean) =>
      teamsApi.update(team.id, { reuseSession: next }),
    onSuccess: () => {
      setSettingNotice(null);
      queryClient.invalidateQueries({ queryKey: ["team", team.id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    },
    onError: (err) =>
      setSettingNotice({
        kind: "error",
        text: isApiError(err) ? err.message : "更新失败",
      }),
  });

  const members: any[] = team?.members ?? [];
  const mainMember = members.find((m: any) => m.id === team?.mainAgentMemberId);
  const reuseSession = !!team?.reuseSession;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
      }}
    >
      <div style={panelTabBarStyle}>
        {[
          {
            key: "overview" as const,
            label: "概览",
            icon: "overview" as const,
          },
          { key: "members" as const, label: "成员", icon: "users" as const },
          { key: "channels" as const, label: "渠道", icon: "channel" as const },
          { key: "memories" as const, label: "记忆", icon: "memory" as const },
          { key: "stats" as const, label: "统计", icon: "stats" as const },
        ].map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => {
              setSettingNotice(null);
              setSubTab(tab.key);
            }}
            style={{ ...panelTabStyle(subTab === tab.key), flex: 1 }}
          >
            <PanelIcon name={tab.icon} size={13} />
            {tab.label}
          </button>
        ))}
      </div>
      <div
        data-testid="team-subtab-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: space.md,
          display: "flex",
          flexDirection: "column",
          gap: space.md,
        }}
      >
        {/*
          跨子页提示条：成功（绿，role=status）/ 失败（红，role=alert）统一语义。
          此前 onToast 成功消息被写进 settingError，且各子页对同一状态颜色相反。
        */}
        {settingNotice && (
          <div
            role={settingNotice.kind === "error" ? "alert" : "status"}
            data-testid="team-subtab-notice"
            data-kind={settingNotice.kind}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: `6px ${space.sm}px`,
              borderRadius: radius.md,
              backgroundColor:
                settingNotice.kind === "error"
                  ? "var(--color-danger-soft)"
                  : "rgba(16,185,129,0.10)",
              border:
                settingNotice.kind === "error"
                  ? "1px solid rgba(239,68,68,0.22)"
                  : "1px solid rgba(16,185,129,0.28)",
              color:
                settingNotice.kind === "error"
                  ? "var(--color-danger-text)"
                  : "#065F46",
              fontSize: fontSize.xs,
              lineHeight: 1.5,
            }}
          >
            <PanelIcon
              name={settingNotice.kind === "error" ? "alert" : "info"}
              size={13}
            />
            {settingNotice.text}
          </div>
        )}
        {subTab === "overview" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.md }}
          >
            {/* 团队信息 */}
            <PanelCard
              style={{
                padding: space.md,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <PanelSectionHeader icon="overview" title="团队信息" />
              <div
                style={{
                  fontSize: 15,
                  fontWeight: 700,
                  color: neutral[900],
                  lineHeight: 1.4,
                  wordBreak: "break-word",
                }}
              >
                {team?.name ?? "未命名团队"}
              </div>
              {team?.description && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 6,
                    fontSize: 12,
                    color: neutral[500],
                    lineHeight: 1.6,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      color: neutral[400],
                      marginTop: 2,
                    }}
                  >
                    <PanelIcon name="message" size={12} />
                  </span>
                  <span>{team.description}</span>
                </div>
              )}
            </PanelCard>

            {/* 主 Agent */}
            <PanelCard
              style={{
                padding: space.md,
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              <PanelSectionHeader icon="bot" title="主 Agent（团队 Leader）" />
              {mainMember ? (
                <PanelGroup style={{ padding: 8 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                    }}
                  >
                    <AgentAvatar
                      role={toRoleKey(mainMember.agent?.role)}
                      size="md"
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: neutral[900],
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {mainMember.alias ?? mainMember.agent?.name ?? "未命名"}
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: neutral[500],
                          marginTop: 1,
                        }}
                      >
                        {roles[toRoleKey(mainMember.agent?.role)]?.label ??
                          "开发者"}
                      </div>
                    </div>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3,
                        fontSize: 10,
                        color: "#FFF",
                        backgroundColor: "#F59E0B",
                        padding: "2px 7px",
                        borderRadius: radius.pill,
                        fontWeight: 700,
                        flexShrink: 0,
                      }}
                    >
                      <PanelIcon name="star" size={10} />主 Agent
                    </span>
                  </div>
                </PanelGroup>
              ) : (
                <div style={{ fontSize: 12, color: neutral[500] }}>
                  未指定主 Agent
                </div>
              )}
            </PanelCard>

            {/* 运行配置 */}
            <TeamRuntimeConfig team={team} />

            {/* 会话设置 */}
            <PanelCard
              style={{
                padding: space.md,
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              <PanelSectionHeader icon="settings" title="会话设置" />
              <PanelGroup style={{ padding: 6, gap: 6 }}>
                <PanelCard style={{ padding: "7px 9px" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 12,
                          fontWeight: 600,
                          color: neutral[700],
                        }}
                      >
                        <PanelIcon name="shield" size={12} />
                        托管模式
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: neutral[500],
                          lineHeight: 1.5,
                          marginTop: 1,
                        }}
                      >
                        {team?.managedMode
                          ? "已开启：由主 Agent 自动响应群聊消息"
                          : "已关闭：@ 消息由人工确认后再执行"}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={team?.managedMode ?? false}
                      aria-label="托管模式"
                      tabIndex={0}
                      onClick={() =>
                        onToggleManagedMode(!(team?.managedMode ?? false))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onToggleManagedMode(!(team?.managedMode ?? false));
                        }
                      }}
                      style={{
                        width: 36,
                        height: 20,
                        borderRadius: 10,
                        backgroundColor:
                          (team?.managedMode ?? false)
                            ? "#0D9488"
                            : neutral[300],
                        position: "relative",
                        cursor: "pointer",
                        border: "none",
                        padding: 0,
                        flexShrink: 0,
                      }}
                    >
                      <span
                        aria-hidden
                        style={{
                          position: "absolute",
                          top: 2,
                          left: (team?.managedMode ?? false) ? 18 : 2,
                          width: 16,
                          height: 16,
                          borderRadius: "50%",
                          backgroundColor: "#FFF",
                          transition: "left .2s",
                        }}
                      />
                    </button>
                  </div>
                </PanelCard>

                <PanelCard style={{ padding: "7px 9px" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 12,
                          fontWeight: 600,
                          color: neutral[700],
                        }}
                      >
                        <PanelIcon name="refresh" size={12} />
                        完成后重置会话
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: neutral[500],
                          lineHeight: 1.5,
                          marginTop: 1,
                        }}
                      >
                        {reuseSession
                          ? "已关闭：任务完成后复用当前会话"
                          : "已开启：任务完成后为下一任务开新会话"}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={!reuseSession}
                      aria-label="完成后重置会话"
                      tabIndex={0}
                      disabled={reuseMutation.isPending}
                      onClick={() => reuseMutation.mutate(!reuseSession)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          reuseMutation.mutate(!reuseSession);
                        }
                      }}
                      style={{
                        width: 36,
                        height: 20,
                        borderRadius: 10,
                        backgroundColor: !reuseSession
                          ? "#0D9488"
                          : neutral[300],
                        position: "relative",
                        cursor: reuseMutation.isPending ? "default" : "pointer",
                        border: "none",
                        padding: 0,
                        flexShrink: 0,
                        opacity: reuseMutation.isPending ? 0.6 : 1,
                      }}
                    >
                      <span
                        aria-hidden
                        style={{
                          position: "absolute",
                          top: 2,
                          left: !reuseSession ? 18 : 2,
                          width: 16,
                          height: 16,
                          borderRadius: "50%",
                          backgroundColor: "#FFF",
                          transition: "left .2s",
                        }}
                      />
                    </button>
                  </div>
                </PanelCard>

                {onOrganizeModeChange && (
                  <div data-testid="team-settings-organize">
                    <PanelCard style={{ padding: "7px 9px" }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: space.sm,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 5,
                              fontSize: 12,
                              fontWeight: 600,
                              color: neutral[700],
                            }}
                          >
                            <PanelIcon name="trash" size={12} />
                            消息清理
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: neutral[500],
                              lineHeight: 1.5,
                              marginTop: 1,
                            }}
                          >
                            进入清理模式后可勾选并物理删除群聊消息（不可恢复）
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOrganizeModeChange(!organizeMode)}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: `4px ${space.sm + 2}px`,
                            borderRadius: radius.pill,
                            border: `1px solid ${
                              organizeMode
                                ? "var(--color-danger-text)"
                                : neutral[200]
                            }`,
                            backgroundColor: organizeMode
                              ? "var(--color-danger-soft)"
                              : "var(--color-surface)",
                            color: organizeMode
                              ? "var(--color-danger-text)"
                              : neutral[600],
                            cursor: "pointer",
                            fontSize: fontSize.xs,
                            fontFamily: fontFamily.body,
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          {organizeMode ? "退出清理" : "清理消息"}
                        </button>
                      </div>
                    </PanelCard>
                  </div>
                )}

                <TeamMemoryCard
                  team={team}
                  taskResetAfterComplete={task?.resetAfterComplete ?? null}
                />
              </PanelGroup>
            </PanelCard>

            {/* 操作区 */}
            <button
              type="button"
              onClick={() =>
                (window.location.href = `/tasks/new?teamId=${team?.id ?? ""}`)
              }
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                width: "100%",
                padding: `${space.sm + 2}px ${space.lg}px`,
                borderRadius: radius.md,
                border: "none",
                backgroundColor: "var(--color-primary)",
                color: "#FFF",
                fontSize: fontSize.sm,
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              <PanelIcon name="plus" size={14} />
              创建任务
            </button>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                onClick={() =>
                  (window.location.href = `/tasks?teamId=${team?.id ?? ""}`)
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: fontSize.xs,
                  color: "var(--color-accent-text)",
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  padding: 0,
                }}
              >
                <PanelIcon name="task" size={13} />
                全部任务 →
              </button>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 6,
                padding: `7px 9px`,
                borderRadius: radius.md,
                backgroundColor: neutral[50],
                border: `1px solid ${neutral[100]}`,
                fontSize: 10.5,
                color: neutral[500],
                lineHeight: 1.5,
              }}
            >
              <span style={{ display: "inline-flex", marginTop: 1 }}>
                <PanelIcon name="info" size={11} />
              </span>
              成员的新增/移除/模型与节点配置在「成员」子页
            </div>
          </div>
        )}
        {subTab === "members" && (
          <TeamMembersTab
            team={team}
            onToast={(text) => setSettingNotice({ kind: "success", text })}
          />
        )}
        {subTab === "channels" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.lg }}
          >
            <ChannelBindingCard
              teamId={team?.id ?? ""}
              kind="message"
              title="消息渠道（入站）"
              hint="绑定后接收该渠道的消息到团队群聊"
              managePath="/integrations"
            />
            <ChannelBindingCard
              teamId={team?.id ?? ""}
              kind="notification"
              title="通知渠道（出站）"
              hint="绑定后向该渠道发送任务通知"
              managePath="/integrations"
            />
          </div>
        )}
        {subTab === "memories" && (
          <TeamMemoriesTab teamId={team?.id ?? ""} teamName={team?.name} />
        )}
        {subTab === "stats" && (
          <TeamStatsTab teamId={team?.id ?? ""} teamName={team?.name} />
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 任务子 Tab                                                          */
/* ------------------------------------------------------------------ */
type TaskSubTab = "status" | "output" | "issues" | "triggers";

/** 任务优先级中文标签（对齐 tasks/new 与 teams/[id]/tasks 既有映射）。 */
const TASK_PRIORITY_LABEL: Record<string, string> = {
  high: "高",
  medium: "中",
  normal: "中",
  low: "低",
};

const ISSUE_STATUS_FILTER_OPTIONS: Array<{
  value: TaskIssueFilterState["status"];
  label: string;
}> = [
  { value: "all", label: "全部状态" },
  { value: "open", label: "待处理" },
  { value: "in_progress", label: "进行中" },
  { value: "resolved", label: "已解决" },
  { value: "closed", label: "已关闭" },
  { value: "rejected", label: "已拒绝" },
];

const ISSUE_PRIORITY_FILTER_OPTIONS: Array<{
  value: TaskIssueFilterState["priority"];
  label: string;
}> = [
  { value: "all", label: "全部优先级" },
  { value: "high", label: "高优先" },
  { value: "medium", label: "中优先" },
  { value: "low", label: "低优先" },
];

const ISSUE_SORT_FIELD_OPTIONS: Array<{
  value: TaskIssueFilterState["sortBy"];
  label: string;
}> = [
  { value: "createdAt", label: "按创建时间" },
  { value: "priority", label: "按优先级" },
  { value: "status", label: "按状态" },
];

const ARTIFACT_DOC_TYPE_FILTER_OPTIONS: Array<{
  value: TaskArtifactFilterState["docType"];
  label: string;
}> = [
  { value: "all", label: "全部文档类型" },
  { value: "md", label: "Markdown（md）" },
  { value: "word", label: "Word（doc/docx）" },
  { value: "excel", label: "Excel（xls/xlsx）" },
  { value: "ppt", label: "PPT（ppt/pptx）" },
  { value: "pdf", label: "PDF" },
  { value: "html", label: "HTML" },
  { value: "image", label: "图片（png/jpg…）" },
  { value: "code", label: "代码/配置/文本" },
  { value: "text", label: "结论文本" },
  { value: "other", label: "其他文件" },
];

const ARTIFACT_ACCEPTED_FILTER_OPTIONS: Array<{
  value: TaskArtifactFilterState["accepted"];
  label: string;
}> = [
  { value: "all", label: "全部验收状态" },
  { value: "true", label: "已验收" },
  { value: "false", label: "未验收" },
];

const ARTIFACT_SORT_FIELD_OPTIONS: Array<{
  value: TaskArtifactFilterState["sortBy"];
  label: string;
}> = [
  { value: "createdAt", label: "按创建时间" },
  { value: "updatedAt", label: "按更新时间" },
];

function artifactSortDirectionLabel(filters: TaskArtifactFilterState): string {
  return filters.sortOrder === "asc" ? "最旧优先" : "最新优先";
}

/** 排序方向按钮文案：按当前排序字段给出直观方向语义。 */
function issueSortDirectionLabel(filters: TaskIssueFilterState): string {
  if (filters.sortBy === "priority") {
    return filters.sortOrder === "asc" ? "高→低" : "低→高";
  }
  if (filters.sortBy === "status") {
    return filters.sortOrder === "asc" ? "待处理在前" : "已拒绝在前";
  }
  return filters.sortOrder === "asc" ? "最旧优先" : "最新优先";
}

/**
 * GET /triggers 服务端展示富化（triggers-display 契约；字段缺失时逐项降级，老服务端兼容）。
 * 对齐 server `TriggerDisplay`（timers/triggers.service.ts）与
 * web/app/(main)/system/triggers/page.tsx 的同名接口。
 */
export interface TriggerDisplay {
  scopeLabel?: string | null;
  scopeTeam?: string | null;
  ownerLabel?: string | null;
  taskLabel?: string | null;
  description?: string | null;
  mechanism?: TriggerMechanism;
  mechanismLabel?: string;
  scheduleText?: string;
  creatorLabel?: string;
  recipientLabel?: string;
  recipientChannel?: string | null;
  repeatText?: string | null;
  /** 详情用完整内容（列表的 description 是截断版；老服务端缺失时回退）。 */
  descriptionFull?: string;
}

/** 触发器行（对齐 GET /triggers → items[] 白名单字段 + 派生 source，todo-18 只读消费）。 */
export interface TriggerItem {
  id: string;
  kind: string;
  status: string;
  dueAt: string | null;
  nextFireAt: string | null;
  scopeType: string | null;
  scopeId: string | null;
  ownerInstanceId: string | null;
  fireCount: number;
  skipReason: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: string;
  /** 系统触发器只读，Agent 触发器可取消（plan decision 5，后端二次强制）。 */
  source: "agent" | "system";
  /** 服务端展示富化（缺失/为空时行内逐项降级，老服务端兼容）。 */
  display?: TriggerDisplay | null;
}

interface TriggersResponse {
  items: TriggerItem[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 触发器列表查询键（todo-18）：按当前任务/团队缓存。
 * 会话页实时桥尚无 trigger 事件族，沿用 30s 轮询与计划/产出查询同节奏。
 */
export function triggersQueryKey(taskId: string, teamId: string): string[] {
  return taskId ? ["task", taskId, "triggers"] : ["team", teamId, "triggers"];
}

/**
 * 触发器列表共享查询（badge 与面板同 key）。
 * 任务 + 团队两路合并去重：会话静默看门狗按 scopeType=team 归属，payload 里
 * 没有 taskId，只按 taskId 查会让「任务 › 触发」Tab 看不到本会话产生的看门狗。
 */
function useTaskTriggers(taskId: string, teamId: string) {
  return useQuery({
    queryKey: triggersQueryKey(taskId, teamId),
    queryFn: () =>
      taskId
        ? api.get<TriggersResponse>("/triggers", {
            // 成员调用必须同时带 teamId：服务端对非管理员强制要求团队作用域，
            // 即使已按 taskId 过滤也如此（否则 403 TRIGGER_TEAM_SCOPE_REQUIRED）。
            query: {
              taskId,
              ...(teamId ? { teamId } : {}),
              page: 1,
              pageSize: 100,
            },
          })
        : api.get<TriggersResponse>("/triggers", {
            query: { teamId, page: 1, pageSize: 100 },
          }),
    enabled: !!(taskId || teamId),
    // 错误态暂停轮询：接口持续报错时不再每 30s 重打刷错误条；用户手动重试或查询重新成功后恢复。
    refetchInterval: (query) =>
      query.state.status === "error" ? false : 30_000,
    retry: false,
  });
}

/** 触发器状态主题（对齐 status ∈ pending|firing|fired|cancelled|failed）。 */
const TRIGGER_STATUS_THEME: Record<string, { label: string; color: string }> = {
  pending: { label: "待触发", color: "#F59E0B" },
  firing: { label: "触发中", color: "#0D9488" },
  fired: { label: "已触发", color: "#10B981" },
  cancelled: { label: "已取消", color: neutral[400] },
  failed: { label: "失败", color: "var(--color-danger-text)" },
};

/**
 * 触发时间人话标签（对齐原型「今天 02:00」形态）：今/明/昨 + HH:mm，更远用 M/D HH:mm。
 * 一次性触发器（催办等）nextFireAt 恒为 null → 回落 dueAt；若该时刻已过而仍 pending，
 * 前缀「应于」——否则过去的绝对时间戳会被误读成「已触发」。
 */
function triggerTimeLabel(t: TriggerItem): string {
  // 周期任务由服务端给出「每天 09:00（北京时间）」等人话，不再只显示裸时间戳。
  const schedule = triggerScheduleText(t);
  if (schedule) return schedule;
  const iso = t.nextFireAt ?? t.dueAt;
  if (!iso) return "—";
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const dayStart = (x: Date): number =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dayDiff = Math.round((dayStart(d) - dayStart(new Date())) / 86_400_000);
  const label =
    dayDiff === 0
      ? `今天 ${hm}`
      : dayDiff === 1
        ? `明天 ${hm}`
        : dayDiff === -1
          ? `昨天 ${hm}`
          : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  return t.status === "pending" && ms < Date.now() ? `应于 ${label}` : label;
}

/** 绝对时间短标签（无效/缺失返回 null，调用方跳过该行）。 */
function localDateTimeLabel(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleString("zh-CN");
}

/** 行标题：display.description（人话）优先，缺失回退「机制 · 时间 · 接收者」；永不用 raw id/raw kind。 */
function triggerTitleOf(t: TriggerItem): string {
  const desc = t.display?.description?.trim();
  if (desc) return desc;
  // 描述缺失时也给人话：机制 · 时间 · 接收者，永不暴露 raw id / raw kind。
  return [
    triggerMechanismLabel(t),
    triggerScheduleText(t) ?? triggerTimeLabel(t),
    triggerRecipient(t),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * 触发 Tab 面板：当前任务/团队作用域的触发器只读列表。
 * 系统来源行只读（无取消按钮），Agent 来源行可经 ConfirmDialog 取消。
 */
function TaskTriggersBlock({
  taskId,
  teamId,
}: {
  taskId: string;
  teamId: string;
}) {
  const queryClient = useQueryClient();
  const triggersQuery = useTaskTriggers(taskId, teamId);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  /** 详情弹窗当前展示的触发器（点行弹出；行内只留「来源 · 时间」，元信息收进弹窗）。 */
  const [detailTrigger, setDetailTrigger] = useState<TriggerItem | null>(null);
  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/triggers/${id}`),
    onSuccess: () => {
      setConfirmId(null);
      setCancelError(null);
      queryClient.invalidateQueries({
        queryKey: triggersQueryKey(taskId, teamId),
      });
    },
    onError: (err) => {
      setCancelError(isApiError(err) ? err.message : "取消失败");
    },
  });
  const items: TriggerItem[] = triggersQuery.data?.items ?? [];
  const confirmItem = confirmId
    ? (items.find((t) => t.id === confirmId) ?? null)
    : null;
  return (
    <div
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        padding: "10px",
        borderRadius: radius.lg,
        backgroundColor: neutral[50],
        border: `1px solid ${neutral[100]}`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <PanelSectionHeader icon="zap" title="触发器" />
        <span
          style={{
            fontSize: 10.5,
            fontWeight: 600,
            color: neutral[500],
            backgroundColor: neutral[100],
            border: `1px solid ${neutral[200]}`,
            padding: "1px 7px",
            borderRadius: radius.pill,
            flexShrink: 0,
          }}
        >
          {items.filter((t) => t.status === "pending").length} 待触发
        </span>
      </div>
      {triggersQuery.isPending ? (
        <div
          style={{
            fontSize: fontSize.xs,
            color: neutral[400],
            padding: `${space.md}px`,
            border: `1px solid ${neutral[200]}`,
            borderRadius: radius.md,
            textAlign: "center",
          }}
        >
          加载中…
        </div>
      ) : triggersQuery.isError ? (
        <div
          data-testid="trigger-list-error"
          role="alert"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            backgroundColor: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.14)",
            borderRadius: radius.md,
            padding: `${space.sm}px ${space.md}px`,
          }}
        >
          {isApiError(triggersQuery.error)
            ? triggersQuery.error.message
            : "触发器加载失败"}
        </div>
      ) : items.length === 0 ? (
        <div
          data-testid="trigger-empty"
          style={{
            fontSize: fontSize.xs,
            color: neutral[400],
            padding: `${space.md}px`,
            border: `1px dashed ${neutral[200]}`,
            borderRadius: radius.md,
            textAlign: "center",
          }}
        >
          暂无触发器
        </div>
      ) : (
        <div
          style={{ display: "flex", flexDirection: "column", gap: space.xs }}
        >
          {items.map((t) => {
            const st = TRIGGER_STATUS_THEME[t.status] ?? {
              label: t.status,
              color: neutral[500],
            };
            const title = triggerTitleOf(t);
            return (
              <div
                key={t.id}
                data-testid="trigger-row"
                data-trigger-id={t.id}
                data-kind={t.kind}
                data-source={t.source}
                data-status={t.status}
                role="button"
                tabIndex={0}
                title="点击查看详情"
                onClick={() => setDetailTrigger(t)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setDetailTrigger(t);
                  }
                }}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: space.xs,
                  width: "100%",
                  boxSizing: "border-box",
                  fontSize: fontSize.sm,
                  color: neutral[700],
                  padding: `${space.xs}px ${space.sm}px`,
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.md,
                  backgroundColor: "var(--color-surface)",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                    minWidth: 0,
                  }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: "50%",
                      backgroundColor: st.color,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    data-testid="trigger-title"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontWeight: 500,
                    }}
                  >
                    {title}
                  </span>
                  <span
                    style={{
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                      color: st.color,
                    }}
                  >
                    {st.label}
                  </span>
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.xs,
                    paddingLeft: 15,
                    fontSize: 10,
                    color: neutral[400],
                  }}
                >
                  <span>{triggerMechanismLabel(t)}</span>
                  <span aria-hidden style={{ color: neutral[300] }}>
                    ·
                  </span>
                  <span>{t.source === "agent" ? "Agent" : "系统"}</span>
                  <span aria-hidden style={{ color: neutral[300] }}>
                    ·
                  </span>
                  <span
                    data-testid="trigger-time"
                    style={{ whiteSpace: "nowrap" }}
                  >
                    {triggerTimeLabel(t)}
                  </span>
                  {t.source === "agent" && (
                    <button
                      type="button"
                      data-testid="trigger-cancel"
                      data-trigger-id={t.id}
                      disabled={cancelMutation.isPending}
                      title="取消该触发器"
                      onClick={(e) => {
                        e.stopPropagation();
                        setCancelError(null);
                        setConfirmId(t.id);
                      }}
                      style={{
                        marginLeft: "auto",
                        padding: "2px 8px",
                        borderRadius: radius.pill,
                        border: "1px solid rgba(239,68,68,0.22)",
                        backgroundColor: "rgba(239,68,68,0.06)",
                        color: "var(--color-danger-text)",
                        fontSize: 10,
                        fontWeight: 500,
                        cursor: cancelMutation.isPending
                          ? "default"
                          : "pointer",
                        opacity: cancelMutation.isPending ? 0.6 : 1,
                        fontFamily: fontFamily.body,
                        flexShrink: 0,
                      }}
                    >
                      取消
                    </button>
                  )}
                </div>
                {(t.skipReason || t.status === "cancelled") && (
                  <div
                    data-testid="trigger-skip-reason"
                    style={{
                      paddingLeft: 15,
                      fontSize: 10,
                      color: t.skipReason
                        ? "var(--color-warn-text)"
                        : neutral[400],
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {t.status === "cancelled" ? "取消原因" : "跳过原因"}：
                    {t.skipReason ?? "未记录（历史数据）"}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {cancelError && (
        <div
          data-testid="trigger-cancel-error"
          role="alert"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            backgroundColor: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.14)",
            borderRadius: radius.sm,
            padding: `${space.xs}px ${space.sm}px`,
          }}
        >
          {cancelError}
        </div>
      )}
      <TriggerDetailModal
        trigger={detailTrigger}
        onCancel={(t) => {
          setDetailTrigger(null);
          setCancelError(null);
          setConfirmId(t.id);
        }}
        onClose={() => setDetailTrigger(null)}
      />
      <ConfirmDialog
        open={!!confirmItem}
        testid="trigger-cancel"
        title="取消触发器"
        description={
          confirmItem
            ? `确定取消触发器「${triggerTitleOf(confirmItem)}」吗？取消后不再触发。`
            : undefined
        }
        confirmLabel="确认取消"
        pendingLabel="取消中…"
        submitting={cancelMutation.isPending}
        onClose={() => {
          if (!cancelMutation.isPending) setConfirmId(null);
        }}
        onConfirm={() => confirmId && cancelMutation.mutate(confirmId)}
      />
    </div>
  );
}

function TaskSubTabs({
  team,
  task,
  taskId,
  artifactsQuery,
  artifactFilters,
  onArtifactFiltersChange,
  issuesQuery,
  issueFilters,
  onIssueFiltersChange,
  agents,
  onEditTaskInfo,
  onOpenArtifacts,
  onOpenIssues,
  onOpenIssueDetail,
  onOpenArtifactDoc,
  selectedTaskId,
  onSelectTask,
  onOpenTaskDetail,
  subTab: controlledSub,
  onSubTabChange,
}: {
  team: any;
  task: any;
  taskId: string;
  artifactsQuery: any;
  artifactFilters?: TaskArtifactFilterState;
  onArtifactFiltersChange?: (patch: Partial<TaskArtifactFilterState>) => void;
  issuesQuery: any;
  issueFilters?: TaskIssueFilterState;
  onIssueFiltersChange?: (patch: Partial<TaskIssueFilterState>) => void;
  agents: any[];
  onEditTaskInfo: () => void;
  onOpenArtifacts: () => void;
  onOpenIssues: () => void;
  onOpenIssueDetail?: (issueId: string) => void;
  onOpenArtifactDoc?: (artifact: ArtifactItem) => void;
  /** 聚焦任务 id（会话页 effectivePanelTaskId；列表/下拉选中态与筛选换绑依据）。 */
  selectedTaskId?: string | null;
  /** 切换聚焦任务（写会话页 `?task=` 参数，所有子 Tab 同步）。 */
  onSelectTask?: (taskId: string) => void;
  /** 打开任务详情抽屉（会话页提供；活跃行点击触发）。 */
  onOpenTaskDetail?: (taskId: string) => void;
  subTab?: TaskSubTab;
  onSubTabChange?: (t: TaskSubTab) => void;
}) {
  const [innerSubTab, setInnerSubTab] = useState<TaskSubTab>("status");
  const subTab = controlledSub ?? innerSubTab;
  const setSubTab = onSubTabChange ?? setInnerSubTab;
  const isCurrent = team?.currentTaskId === taskId;
  const teamScopeId: string = team?.id ?? "";
  const triggersQuery = useTaskTriggers(taskId, teamScopeId);
  const pendingTriggers = (triggersQuery.data?.items ?? []).filter(
    (t) => t.status === "pending",
  ).length;
  const statusLabel = task
    ? task.status === "queued"
      ? "排队中"
      : task.status === "pending"
        ? "待开始"
        : task.status === "in_progress"
          ? "进行中"
          : task.status === "pending_review"
            ? "待验收"
            : task.status === "completed"
              ? "已完成"
              : "已归档"
    : "";
  const statusMetaRows = [
    {
      label: "优先级",
      value: task?.priority
        ? (TASK_PRIORITY_LABEL[task.priority] ?? task.priority)
        : null,
    },
    { label: "创建人", value: task?.createdBy ?? null },
    { label: "创建时间", value: localDateTimeLabel(task?.createdAt) },
  ].filter((r) => r.value);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
      }}
    >
      <div style={panelTabBarStyle}>
        {[
          {
            key: "status" as const,
            label: "状态",
            icon: "activity" as const,
            badge: null as string | null,
          },
          {
            key: "output" as const,
            label: "产出",
            icon: "file" as const,
            badge: artifactsQuery.data?.total
              ? String(artifactsQuery.data.total)
              : null,
          },
          {
            key: "issues" as const,
            label: "Issue",
            icon: "alert" as const,
            badge: issuesQuery.data?.total
              ? String(issuesQuery.data.total)
              : null,
          },
          {
            key: "triggers" as const,
            label: "触发",
            icon: "zap" as const,
            badge: pendingTriggers > 0 ? String(pendingTriggers) : null,
          },
        ].map((tab) => (
          <button
            key={tab.key}
            type="button"
            data-testid={
              tab.key === "triggers" ? "task-subtab-triggers" : undefined
            }
            onClick={() => setSubTab(tab.key)}
            style={{ ...panelTabStyle(subTab === tab.key), flex: 1 }}
          >
            <PanelIcon name={tab.icon} size={13} />
            {tab.label}
            {tab.badge && (
              <span
                style={{
                  fontSize: 10,
                  color: "#FFF",
                  backgroundColor: subTab === tab.key ? "#0D9488" : "#F59E0B",
                  padding: "0 5px",
                  borderRadius: radius.pill,
                  fontWeight: 700,
                }}
              >
                {tab.badge}
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        data-testid="task-subtab-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: space.md,
          display: "flex",
          flexDirection: "column",
          gap: space.md,
        }}
      >
        {subTab !== "status" && (
          <div
            data-testid="task-picker-row"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: space.xs,
            }}
          >
            <span
              style={{
                fontSize: fontSize.xs,
                color: neutral[400],
                flexShrink: 0,
              }}
            >
              查看任务
            </span>
            <TaskPickerSelect
              team={team}
              selectedTaskId={selectedTaskId ?? taskId}
              onSelectTask={onSelectTask}
              testid={`task-picker-${subTab}`}
            />
          </div>
        )}
        {subTab === "status" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.lg }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
                padding: "10px",
                borderRadius: radius.lg,
                backgroundColor: isCurrent
                  ? "color-mix(in srgb, var(--color-primary) 5%, var(--color-surface))"
                  : "var(--color-surface)",
                border: `1px solid ${isCurrent ? "color-mix(in srgb, var(--color-primary) 24%, transparent)" : neutral[200]}`,
              }}
            >
              {/*
                当前聚焦任务的可测试锚点：/chat 下旧顶栏「当前任务胶囊」
                （team-session-current-task）因 embedded 模式不再渲染，
                聚焦任务改由右栏状态卡承载 —— 这里提供同职责的 taskId 锚点供 e2e 断言。
              */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    color: "var(--color-accent-text)",
                    flexShrink: 0,
                  }}
                >
                  <PanelIcon name="task" size={14} />
                </span>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 700,
                    color: neutral[900],
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    minWidth: 0,
                  }}
                  title={task.title}
                  data-testid="panel-task-title"
                  data-task-id={taskId}
                >
                  {task.title}
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                }}
              >
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.xs,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      flexShrink: 0,
                      backgroundColor:
                        task.status === "in_progress"
                          ? "#10B981"
                          : task.status === "queued"
                            ? "#F59E0B"
                            : task.status === "pending"
                              ? "#0D9488"
                              : neutral[300],
                    }}
                  />
                  <span
                    style={{
                      whiteSpace: "nowrap",
                      fontSize: fontSize.xs,
                      color: "#FFF",
                      backgroundColor:
                        task.status === "queued"
                          ? "#F59E0B"
                          : task.status === "in_progress"
                            ? "#10B981"
                            : "#0D9488",
                      padding: "1px 6px",
                      borderRadius: radius.pill,
                    }}
                  >
                    {statusLabel}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={onEditTaskInfo}
                  style={{
                    padding: `2px ${space.sm}px`,
                    borderRadius: radius.sm,
                    border: "none",
                    background: "none",
                    fontSize: fontSize.xs,
                    color: neutral[400],
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    fontFamily: fontFamily.body,
                  }}
                >
                  编辑
                </button>
              </div>
              <TaskStatusActions
                taskId={taskId}
                status={task.status as TaskApiStatus}
                layout="row"
              />
              {statusMetaRows.length > 0 && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                    gap: 6,
                    padding: 6,
                    borderRadius: radius.md,
                    backgroundColor: neutral[50],
                    border: `1px solid ${neutral[100]}`,
                    fontSize: 10.5,
                  }}
                >
                  {statusMetaRows.map((r) => (
                    <div
                      key={r.label}
                      style={{
                        minWidth: 0,
                        padding: "4px 6px",
                        borderRadius: radius.sm,
                        backgroundColor: "var(--color-surface)",
                        border: `1px solid ${neutral[100]}`,
                      }}
                    >
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          color: neutral[500],
                        }}
                      >
                        <PanelIcon
                          name={
                            r.label === "优先级"
                              ? "zap"
                              : r.label === "创建人"
                                ? "user"
                                : "calendar"
                          }
                          size={10}
                        />
                        {r.label}
                      </div>
                      <div
                        style={{
                          marginTop: 2,
                          fontWeight: 600,
                          color: neutral[700],
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {r.value}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <TeamTaskListCard
              team={team}
              selectedTaskId={selectedTaskId ?? taskId}
              onSelectTask={onSelectTask}
              onOpenTaskDetail={onOpenTaskDetail}
            />
          </div>
        )}
        {subTab === "output" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.lg }}
          >
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: space.sm,
                }}
              >
                <PanelSectionHeader icon="file" title="产出物" />
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: neutral[500],
                    backgroundColor: neutral[100],
                    border: `1px solid ${neutral[200]}`,
                    padding: "1px 7px",
                    borderRadius: radius.pill,
                    flexShrink: 0,
                  }}
                >
                  {artifactsQuery.data?.total ?? 0} 个
                </span>
              </div>
              <div
                data-testid="task-artifacts-controls"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  marginBottom: space.sm,
                }}
              >
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <select
                    data-testid="task-artifacts-type-filter"
                    aria-label="按文档类型筛选产出物"
                    value={
                      (artifactFilters ?? DEFAULT_TASK_ARTIFACT_FILTERS).docType
                    }
                    onChange={(e) =>
                      onArtifactFiltersChange?.({
                        docType: e.target
                          .value as TaskArtifactFilterState["docType"],
                      })
                    }
                    style={{
                      flex: 1,
                      minWidth: 90,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ARTIFACT_DOC_TYPE_FILTER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <select
                    data-testid="task-artifacts-accepted-filter"
                    aria-label="按验收状态筛选产出物"
                    value={
                      (artifactFilters ?? DEFAULT_TASK_ARTIFACT_FILTERS)
                        .accepted
                    }
                    onChange={(e) =>
                      onArtifactFiltersChange?.({
                        accepted: e.target
                          .value as TaskArtifactFilterState["accepted"],
                      })
                    }
                    style={{
                      flex: 1,
                      minWidth: 100,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ARTIFACT_ACCEPTED_FILTER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <select
                    data-testid="task-artifacts-sort-by"
                    aria-label="产出物排序字段"
                    value={
                      (artifactFilters ?? DEFAULT_TASK_ARTIFACT_FILTERS).sortBy
                    }
                    onChange={(e) =>
                      onArtifactFiltersChange?.({
                        sortBy: e.target
                          .value as TaskArtifactFilterState["sortBy"],
                      })
                    }
                    style={{
                      flex: 1,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ARTIFACT_SORT_FIELD_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="task-artifacts-sort-order"
                    aria-label="切换产出物排序方向"
                    onClick={() => {
                      const cur =
                        artifactFilters ?? DEFAULT_TASK_ARTIFACT_FILTERS;
                      onArtifactFiltersChange?.({
                        sortOrder: cur.sortOrder === "asc" ? "desc" : "asc",
                      });
                    }}
                    style={{
                      padding: "4px 8px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[600],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {artifactSortDirectionLabel(
                      artifactFilters ?? DEFAULT_TASK_ARTIFACT_FILTERS,
                    )}
                  </button>
                </div>
              </div>
              {artifactsQuery.isError ? (
                <div
                  data-testid="artifacts-error"
                  role="alert"
                  style={{
                    fontSize: fontSize.xs,
                    color: "var(--color-danger-text)",
                    backgroundColor: "rgba(239,68,68,0.08)",
                    border: "1px solid rgba(239,68,68,0.14)",
                    borderRadius: radius.md,
                    padding: `${space.sm}px ${space.md}px`,
                  }}
                >
                  {isApiError(artifactsQuery.error)
                    ? artifactsQuery.error.message
                    : "产出物加载失败"}
                </div>
              ) : (artifactsQuery.data?.items ?? []).length === 0 ? (
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[400],
                    padding: `${space.md}px`,
                    border: `1px dashed ${neutral[200]}`,
                    borderRadius: radius.md,
                    textAlign: "center",
                  }}
                >
                  暂无产出物
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: 6,
                    borderRadius: radius.lg,
                    backgroundColor: neutral[50],
                    border: `1px solid ${neutral[100]}`,
                  }}
                >
                  {(artifactsQuery.data?.items ?? []).map((a: ArtifactItem) => {
                    const typeTheme =
                      ARTIFACT_TYPE_THEME[a.type] ?? ARTIFACT_TYPE_THEME.file;
                    const row = (
                      <>
                        <span
                          aria-hidden
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: "50%",
                            backgroundColor: typeTheme.color,
                            flexShrink: 0,
                          }}
                        />
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            display: "flex",
                            flexDirection: "column",
                          }}
                        >
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              fontWeight: 500,
                            }}
                          >
                            {a.title ?? a.id}
                          </span>
                          <span style={{ fontSize: 10, color: neutral[400] }}>
                            {(a.type === "text"
                              ? "结论文本"
                              : a.fileExt
                                ? a.fileExt.toUpperCase()
                                : (ARTIFACT_TYPE_LABEL[a.type] ?? a.type)) +
                              ` · v${a.currentVersion}` +
                              (a.acceptedFlag ? " · 已验收" : "")}
                          </span>
                        </span>
                        {onOpenArtifactDoc && (
                          <span
                            aria-hidden
                            style={{
                              color: neutral[300],
                              fontSize: fontSize.xs,
                              flexShrink: 0,
                            }}
                          >
                            ›
                          </span>
                        )}
                      </>
                    );
                    const rowStyle = {
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      width: "100%",
                      boxSizing: "border-box" as const,
                      fontSize: fontSize.sm,
                      color: neutral[700],
                      padding: `${space.xs}px ${space.sm}px`,
                      border: `1px solid ${neutral[200]}`,
                      borderRadius: radius.md,
                      backgroundColor: "var(--color-surface)",
                    };
                    return onOpenArtifactDoc ? (
                      <button
                        key={a.id}
                        type="button"
                        title="在文档站中查看"
                        onClick={() => onOpenArtifactDoc(a)}
                        style={{
                          ...rowStyle,
                          cursor: "pointer",
                          textAlign: "left",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        {row}
                      </button>
                    ) : (
                      <div key={a.id} style={rowStyle}>
                        {row}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={onOpenArtifacts}
                    style={{
                      fontSize: fontSize.xs,
                      color: "#0D9488",
                      background: "none",
                      border: "none",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    查看全部 →
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
        {subTab === "issues" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.lg }}
          >
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: space.sm,
                }}
              >
                <PanelSectionHeader icon="alert" title="待办 Issue" />
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: neutral[500],
                    backgroundColor: neutral[100],
                    border: `1px solid ${neutral[200]}`,
                    padding: "1px 7px",
                    borderRadius: radius.pill,
                    flexShrink: 0,
                  }}
                >
                  {issuesQuery.data?.total ?? 0} 个
                </span>
              </div>
              <div
                data-testid="task-issues-controls"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  marginBottom: space.sm,
                }}
              >
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <select
                    data-testid="task-issues-status-filter"
                    aria-label="按状态筛选 Issue"
                    value={(issueFilters ?? DEFAULT_TASK_ISSUE_FILTERS).status}
                    onChange={(e) =>
                      onIssueFiltersChange?.({
                        status: e.target
                          .value as TaskIssueFilterState["status"],
                      })
                    }
                    style={{
                      flex: 1,
                      minWidth: 96,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ISSUE_STATUS_FILTER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <select
                    data-testid="task-issues-priority-filter"
                    aria-label="按优先级筛选 Issue"
                    value={
                      (issueFilters ?? DEFAULT_TASK_ISSUE_FILTERS).priority
                    }
                    onChange={(e) =>
                      onIssueFiltersChange?.({
                        priority: e.target
                          .value as TaskIssueFilterState["priority"],
                      })
                    }
                    style={{
                      flex: 1,
                      minWidth: 96,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ISSUE_PRIORITY_FILTER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <select
                    data-testid="task-issues-sort-by"
                    aria-label="Issue 排序字段"
                    value={(issueFilters ?? DEFAULT_TASK_ISSUE_FILTERS).sortBy}
                    onChange={(e) => {
                      const sortBy = e.target
                        .value as TaskIssueFilterState["sortBy"];
                      onIssueFiltersChange?.({
                        sortBy,
                        sortOrder: sortBy === "createdAt" ? "desc" : "asc",
                      });
                    }}
                    style={{
                      flex: 1,
                      padding: "4px 6px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                    }}
                  >
                    {ISSUE_SORT_FIELD_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="task-issues-sort-order"
                    aria-label="切换 Issue 排序方向"
                    onClick={() => {
                      const cur = issueFilters ?? DEFAULT_TASK_ISSUE_FILTERS;
                      onIssueFiltersChange?.({
                        sortOrder: cur.sortOrder === "asc" ? "desc" : "asc",
                      });
                    }}
                    style={{
                      padding: "4px 8px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[600],
                      fontSize: fontSize.xs,
                      fontFamily: fontFamily.body,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {issueSortDirectionLabel(
                      issueFilters ?? DEFAULT_TASK_ISSUE_FILTERS,
                    )}
                  </button>
                </div>
              </div>
              {issuesQuery.isError ? (
                <div
                  data-testid="issues-error"
                  role="alert"
                  style={{
                    fontSize: fontSize.xs,
                    color: "var(--color-danger-text)",
                    backgroundColor: "rgba(239,68,68,0.08)",
                    border: "1px solid rgba(239,68,68,0.14)",
                    borderRadius: radius.md,
                    padding: `${space.sm}px ${space.md}px`,
                  }}
                >
                  {isApiError(issuesQuery.error)
                    ? issuesQuery.error.message
                    : "Issue 列表加载失败"}
                </div>
              ) : (issuesQuery.data?.items ?? []).length === 0 ? (
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[400],
                    padding: `${space.md}px`,
                    border: `1px dashed ${neutral[200]}`,
                    borderRadius: radius.md,
                    textAlign: "center",
                  }}
                >
                  暂无 Issue
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: 6,
                    borderRadius: radius.lg,
                    backgroundColor: neutral[50],
                    border: `1px solid ${neutral[100]}`,
                  }}
                >
                  {(issuesQuery.data?.items ?? []).map((it: TaskIssueItem) => {
                    const badge =
                      ISSUE_STATUS_BADGE[it.status] ?? ISSUE_STATUS_BADGE.open;
                    const priorityBadge =
                      ISSUE_PRIORITY_BADGE[
                        (it.priority ?? "medium") as keyof typeof ISSUE_PRIORITY_BADGE
                      ] ?? ISSUE_PRIORITY_BADGE.medium;
                    const row = (
                      <>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            display: "flex",
                            flexDirection: "column",
                          }}
                        >
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              fontWeight: 500,
                            }}
                          >
                            {it.title}
                          </span>
                          <span
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 5,
                              fontSize: 10,
                            }}
                          >
                            <span style={{ color: badge.color }}>
                              {badge.label}
                            </span>
                            <span
                              data-testid="task-issue-priority"
                              data-priority={it.priority ?? "medium"}
                              style={{
                                color: priorityBadge.color,
                                backgroundColor: priorityBadge.bg,
                                border: `1px solid ${priorityBadge.border}`,
                                borderRadius: radius.pill,
                                padding: "0 5px",
                                lineHeight: 1.5,
                              }}
                            >
                              {priorityBadge.label}
                            </span>
                          </span>
                        </span>
                        {onOpenIssueDetail && (
                          <span
                            aria-hidden
                            style={{
                              color: neutral[300],
                              fontSize: fontSize.xs,
                              flexShrink: 0,
                            }}
                          >
                            ›
                          </span>
                        )}
                      </>
                    );
                    const rowStyle = {
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      width: "100%",
                      boxSizing: "border-box" as const,
                      fontSize: fontSize.xs,
                      color: neutral[700],
                      padding: `${space.xs}px ${space.sm}px`,
                      border: `1px solid ${neutral[200]}`,
                      borderRadius: radius.md,
                      backgroundColor: "var(--color-surface)",
                    };
                    return onOpenIssueDetail ? (
                      <button
                        key={it.id}
                        type="button"
                        title="查看 Issue 详情"
                        onClick={() => onOpenIssueDetail(it.id)}
                        style={{
                          ...rowStyle,
                          cursor: "pointer",
                          textAlign: "left",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        {row}
                      </button>
                    ) : (
                      <div key={it.id} style={rowStyle}>
                        {row}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={onOpenIssues}
                    style={{
                      fontSize: fontSize.xs,
                      color: "#0D9488",
                      background: "none",
                      border: "none",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    查看全部 →
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
        {subTab === "triggers" && (
          <TaskTriggersBlock taskId={taskId} teamId={teamScopeId} />
        )}
      </div>
    </div>
  );
}

/** 计划文件更新时间短标签（文件被 agent 反复覆盖写，绝对时间意义不大）。 */
function planDocUpdatedLabel(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const diff = Date.now() - t;
  if (diff < 60_000) return "刚刚更新";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前更新`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前更新`;
  return new Date(t).toLocaleString();
}

/* ------------------------------------------------------------------ */
/* 主组件：团队 / 任务 双 Tab                                           */
/* ------------------------------------------------------------------ */
export function TaskRightTabs({
  team,
  task,
  taskId,
  artifactsQuery,
  artifactFilters,
  onArtifactFiltersChange,
  issuesQuery,
  issueFilters,
  onIssueFiltersChange,
  agents,
  onEditTaskInfo,
  onOpenArtifacts,
  onOpenIssues,
  onToggleManagedMode,
  onOpenIssueDetail,
  onOpenArtifactDoc,
  selectedTaskId,
  onSelectTask,
  onOpenTaskDetail,
  organizeMode,
  onOrganizeModeChange,
}: {
  team: any;
  task: any;
  taskId: string;
  artifactsQuery: any;
  artifactFilters?: TaskArtifactFilterState;
  onArtifactFiltersChange?: (patch: Partial<TaskArtifactFilterState>) => void;
  issuesQuery: any;
  issueFilters?: TaskIssueFilterState;
  onIssueFiltersChange?: (patch: Partial<TaskIssueFilterState>) => void;
  agents: any[];
  onEditTaskInfo: () => void;
  onOpenArtifacts: () => void;
  onOpenIssues: () => void;
  onToggleManagedMode: (v: boolean) => void;
  onOpenIssueDetail?: (issueId: string) => void;
  onOpenArtifactDoc?: (artifact: ArtifactItem) => void;
  /** 聚焦任务 id + 切换/打开详情回调（状态 Tab 列表与子 Tab 下拉共用）。 */
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenTaskDetail?: (taskId: string) => void;
  organizeMode?: boolean;
  onOrganizeModeChange?: (next: boolean) => void;
}) {
  const hasTask = !!task;
  const userPickedTabRef = React.useRef(false);
  const [activeMainTab, setActiveMainTab] = React.useState<"team" | "task">(
    hasTask ? "task" : "team",
  );
  const [teamSubTab, setTeamSubTab] = React.useState<TeamSubTab>("overview");
  const [taskSubTab, setTaskSubTab] = React.useState<TaskSubTab>("status");
  // T17: task 异步到达（首渲染恒 null），hasTask 变 true 时自动落任务 Tab；用户手动点过则不再抢回
  React.useEffect(() => {
    if (hasTask && !userPickedTabRef.current) setActiveMainTab("task");
  }, [hasTask]);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
      }}
    >
      {/* 一级 Tab：团队 / 任务 */}
      <div style={panelTabBarStyle}>
        <button
          type="button"
          data-testid="main-tab-team"
          data-active={activeMainTab === "team"}
          onClick={() => {
            userPickedTabRef.current = true;
            setActiveMainTab("team");
          }}
          style={{ ...panelTabStyle(activeMainTab === "team"), flex: 1 }}
        >
          <PanelIcon name="users" size={14} />
          团队
        </button>
        {hasTask && (
          <button
            type="button"
            data-testid="main-tab-task"
            data-active={activeMainTab === "task"}
            onClick={() => {
              userPickedTabRef.current = true;
              setActiveMainTab("task");
            }}
            style={{ ...panelTabStyle(activeMainTab === "task"), flex: 1 }}
          >
            <PanelIcon name="task" size={14} />
            任务
          </button>
        )}
      </div>
      {/* 内容区 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {activeMainTab === "team" && (
          <TeamSubTabs
            team={team}
            task={task}
            onToggleManagedMode={onToggleManagedMode}
            subTab={teamSubTab}
            onSubTabChange={setTeamSubTab}
            organizeMode={organizeMode}
            onOrganizeModeChange={onOrganizeModeChange}
          />
        )}
        {activeMainTab === "task" && hasTask && (
          <TaskSubTabs
            team={team}
            task={task}
            taskId={taskId}
            artifactsQuery={artifactsQuery}
            artifactFilters={artifactFilters}
            onArtifactFiltersChange={onArtifactFiltersChange}
            issuesQuery={issuesQuery}
            issueFilters={issueFilters}
            onIssueFiltersChange={onIssueFiltersChange}
            agents={agents}
            onEditTaskInfo={onEditTaskInfo}
            onOpenArtifacts={onOpenArtifacts}
            onOpenIssues={onOpenIssues}
            onOpenIssueDetail={onOpenIssueDetail}
            onOpenArtifactDoc={onOpenArtifactDoc}
            selectedTaskId={selectedTaskId}
            onSelectTask={onSelectTask}
            onOpenTaskDetail={onOpenTaskDetail}
            subTab={taskSubTab}
            onSubTabChange={setTaskSubTab}
          />
        )}
      </div>
    </div>
  );
}

/** 群聊默认运行配置：默认模型 / 首选 Worker（成员级配置优先）。 */
function TeamRuntimeConfig({ team }: { team: any }) {
  const qc = useQueryClient();
  const modelsQuery = useQuery({
    queryKey: ["models", "team-runtime-config"],
    queryFn: () => fetchAllAvailableModels(),
    enabled: !!team?.id,
  });
  const workersQuery = useQuery({
    queryKey: ["workers", "team-runtime-config"],
    queryFn: () =>
      api.get<Array<{ id: string; name: string | null; status: string }>>(
        "/workers",
      ),
    enabled: !!team?.id,
  });
  const user = useAuthStore((st) => st.user);
  const canEditTeam = hasPermission(user?.permissions, "teams", "edit");
  const selfId = user?.id ?? "";
  const teamUsers = (team.userMembers ?? []) as Array<{
    userId: string;
    role: string;
    user?: {
      username: string;
      displayName: string;
      enabled: boolean;
    } | null;
  }>;
  const userLabel = (m: (typeof teamUsers)[number]) =>
    m.user?.displayName || m.user?.username || m.userId;
  const selfIsMember = teamUsers.some((m) => m.userId === selfId);

  const save = useMutation({
    mutationFn: (payload: {
      defaultModelId?: string | null;
      preferredWorkerId?: string | null;
      mcpIdentityUserId?: string | null;
    }) => teamsApi.update(team.id, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["team", team.id] });
      qc.invalidateQueries({ queryKey: ["teams"] });
    },
  });
  const saveSelf = useMutation({
    mutationFn: (userId: string | null) =>
      teamsApi.updateMcpIdentity(team.id, userId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["team", team.id] });
      qc.invalidateQueries({ queryKey: ["teams"] });
    },
  });
  const fieldLabel = (icon: PanelIconName, label: string) => (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        fontSize: 10.5,
        color: neutral[500],
        lineHeight: 1.4,
      }}
    >
      <PanelIcon name={icon} size={11} />
      {label}
    </span>
  );
  return (
    <PanelCard
      style={{
        padding: space.md,
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
      }}
    >
      <PanelSectionHeader icon="settings" title="运行配置" />
      <div style={{ fontSize: 11, color: neutral[500], lineHeight: 1.5 }}>
        群聊默认；成员单独配置的模型 / Worker 优先。
      </div>
      <PanelGroup style={{ padding: 6, gap: 8 }}>
        <label
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "7px 9px",
            borderRadius: radius.md,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[100]}`,
          }}
        >
          {fieldLabel("models", "默认模型")}
          <SearchableSelect
            testId="team-default-model"
            value={team.defaultModelId ?? ""}
            onChange={(v) => save.mutate({ defaultModelId: v || null })}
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
        <label
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "7px 9px",
            borderRadius: radius.md,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[100]}`,
          }}
        >
          {fieldLabel("server", "首选 Worker")}
          <SearchableSelect
            testId="team-default-worker"
            value={team.preferredWorkerId ?? ""}
            onChange={(v) => save.mutate({ preferredWorkerId: v || null })}
            placeholder="自动调度"
            searchPlaceholder="搜索 Worker"
            options={[
              { value: "", label: "自动调度" },
              ...(workersQuery.data ?? []).map((w) => ({
                value: w.id,
                label: `${w.name ?? w.id}${w.status !== "online" ? "（离线）" : ""}`,
                keywords: w.name ?? w.id,
              })),
            ]}
          />
        </label>
        <label
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "7px 9px",
            borderRadius: radius.md,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[100]}`,
          }}
        >
          {fieldLabel("id", "MCP 固定身份（无轮次时兜底）")}
          <SearchableSelect
            testId="team-mcp-identity"
            value={team.mcpIdentityUserId ?? ""}
            onChange={(v) =>
              canEditTeam
                ? save.mutate({ mcpIdentityUserId: v || null })
                : saveSelf.mutate(v || null)
            }
            placeholder="不固定（按调用者解析）"
            searchPlaceholder="搜索团队成员"
            options={[
              ...(!canEditTeam &&
              team.mcpIdentityUserId &&
              team.mcpIdentityUserId !== selfId
                ? []
                : [{ value: "", label: "不固定（按调用者解析）" }]),
              ...(team.mcpIdentityUserId &&
              !teamUsers.some((m) => m.userId === team.mcpIdentityUserId)
                ? [
                    {
                      value: team.mcpIdentityUserId,
                      label: team.mcpIdentityUserId,
                    },
                  ]
                : []),
              ...(canEditTeam
                ? teamUsers.map((m) => ({
                    value: m.userId,
                    label: userLabel(m),
                    keywords: `${m.user?.username ?? ""} ${userLabel(m)}`,
                  }))
                : teamUsers
                    .filter((m) => m.userId === selfId)
                    .map((m) => ({
                      value: m.userId,
                      label: `${userLabel(m)}（我）`,
                    }))),
              ...(!canEditTeam &&
              team.mcpIdentityUserId &&
              team.mcpIdentityUserId !== selfId &&
              teamUsers.some((m) => m.userId === team.mcpIdentityUserId)
                ? [
                    {
                      value: team.mcpIdentityUserId,
                      label: `${userLabel(
                        teamUsers.find(
                          (m) => m.userId === team.mcpIdentityUserId,
                        )!,
                      )}（当前）`,
                    },
                  ]
                : []),
            ]}
          />
          {!canEditTeam && (
            <span
              style={{ fontSize: 10, color: neutral[500], lineHeight: 1.5 }}
            >
              {selfIsMember
                ? "你可以把自己设为固定身份；其他配置需团队管理员。"
                : "只有团队成员才能设为固定身份。"}
            </span>
          )}
        </label>
      </PanelGroup>
      {(save.isError || saveSelf.isError) && (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 10.5,
            color: "var(--color-danger-text)",
          }}
        >
          <PanelIcon name="alert" size={11} />
          {isApiError(save.error ?? saveSelf.error)
            ? (save.error ?? saveSelf.error)!.message
            : "保存失败"}
        </span>
      )}
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          color: neutral[500],
        }}
      >
        <PanelIcon name="save" size={11} />
        {save.isPending || saveSelf.isPending
          ? "保存中…"
          : canEditTeam
            ? "修改自动保存"
            : "成员可自助设置自己的固定身份"}
      </span>
    </PanelCard>
  );
}
