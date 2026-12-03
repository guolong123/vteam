"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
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
import {
  PlanDocModal,
  type PlanDocContent,
} from "@/src/components/teams/PlanDocModal";
import { ArtifactDocModal } from "@/src/components/teams/ArtifactDocModal";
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
  TaskIssueItem,
} from "@/src/components/tasks/task-detail-types";
import {
  ARTIFACT_TYPE_THEME,
  ARTIFACT_TYPE_LABEL,
  ISSUE_STATUS_BADGE,
} from "@/src/components/tasks/task-detail-types";
import { formatDateOnly } from "@/lib/datetime-format";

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
        queryClient.invalidateQueries({ queryKey: ["team-tasks", teamId] });
        queryClient.invalidateQueries({ queryKey: ["team", teamId] });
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
        padding: `${space.md}px ${space.lg}px`,
        borderRadius: radius.md,
        backgroundColor: neutral[50],
        border: `1px solid ${neutral[200]}`,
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
        <span
          style={{
            fontSize: fontSize.sm,
            fontWeight: 600,
            color: neutral[700],
            flexShrink: 0,
          }}
        >
          团队任务
        </span>
        <span
          style={{
            fontSize: fontSize.xs,
            color: neutral[400],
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
                </div>
              </div>
            );
          })}
        </div>
      )}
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
    <div
      data-testid="team-memory-card"
      style={{
        padding: `${space.md}px ${space.lg}px`,
        borderRadius: radius.md,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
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
        <span
          style={{
            fontSize: fontSize.sm,
            fontWeight: 600,
            color: neutral[700],
          }}
        >
          记忆开关
        </span>
        <span
          style={{
            fontSize: 10,
            color: reuse ? "#0D9488" : "#D97706",
            backgroundColor: reuse
              ? "rgba(13,148,136,0.08)"
              : "rgba(245,158,11,0.10)",
            border: `1px solid ${reuse ? "rgba(13,148,136,0.14)" : "rgba(245,158,11,0.22)"}`,
            padding: "0 6px",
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
          fontSize: fontSize.xs,
          color: neutral[500],
          lineHeight: 1.6,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[200]}`,
          borderRadius: radius.md,
          padding: `${space.sm}px ${space.md}px`,
        }}
      >
        {reuse ? (
          <span>
            <span style={{ fontWeight: 600, color: "#0D9488" }}>
              团队默认保留
            </span>
            ：会话跨任务复用，上下文与历史延续。
          </span>
        ) : (
          <span>
            <span style={{ fontWeight: 600, color: "#D97706" }}>
              团队每任务新会话
            </span>
            ：每任务独立会话，历史隔离。
          </span>
        )}
      </div>
      {interactive && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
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
            padding: `${space.sm}px ${space.md}px`,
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
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 子 Tab 通用样式                                                     */
/* ------------------------------------------------------------------ */
const subTabStyle = (active: boolean): CSSProperties => ({
  padding: `${space.sm}px ${space.md}px`,
  border: "none",
  borderBottom: `2px solid ${active ? "#0D9488" : "transparent"}`,
  backgroundColor: active ? "var(--color-surface)" : "transparent",
  color: active ? "#0D9488" : neutral[500],
  fontSize: fontSize.sm,
  fontWeight: active ? 600 : 400,
  cursor: "pointer",
  fontFamily: fontFamily.body,
  whiteSpace: "nowrap",
  flexShrink: 0,
});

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
    <div
      style={{
        padding: `${space.md}px`,
        borderRadius: radius.md,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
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
        <span
          style={{
            fontSize: fontSize.sm,
            fontWeight: 600,
            color: neutral[700],
          }}
        >
          {title}
        </span>
        <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
          {current.length} 个
        </span>
      </div>
      <div
        style={{ fontSize: fontSize.xs, color: neutral[400], lineHeight: 1.5 }}
      >
        {hint}
      </div>

      {allQuery.isPending ? (
        <div style={{ fontSize: fontSize.xs, color: neutral[400] }}>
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
            fontSize: fontSize.xs,
            color: neutral[400],
            padding: `${space.sm}px`,
            border: `1px dashed ${neutral[200]}`,
            borderRadius: radius.sm,
            textAlign: "center",
          }}
        >
          暂无可用渠道
        </div>
      ) : (
        <div
          style={{ display: "flex", flexDirection: "column", gap: space.xs }}
        >
          {all.map((ch: any) => (
            <label
              key={ch.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.xs}px ${space.sm}px`,
                borderRadius: radius.sm,
                cursor: "pointer",
                border: `1px solid ${current.includes(ch.id) ? "rgba(13,148,136,0.22)" : neutral[200]}`,
                backgroundColor: current.includes(ch.id)
                  ? "rgba(13,148,136,0.06)"
                  : "transparent",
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
                    fontSize: fontSize.sm,
                    color: neutral[800],
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {ch.name}
                </span>
                <span style={{ fontSize: 10, color: neutral[400] }}>
                  {ch.type}
                  {ch.enabled === false ? " · 已停用" : ""}
                </span>
              </span>
            </label>
          ))}
        </div>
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
            padding: `${space.xs}px ${space.md}px`,
            borderRadius: radius.md,
            border: "none",
            backgroundColor: dirty ? "#0D9488" : neutral[200],
            color: dirty ? "#FFF" : neutral[400],
            fontSize: fontSize.xs,
            fontWeight: 500,
            cursor: dirty && !saveMutation.isPending ? "pointer" : "default",
            fontFamily: fontFamily.body,
          }}
        >
          {saveMutation.isPending ? "保存中…" : "保存绑定"}
        </button>
        <button
          type="button"
          onClick={() => (window.location.href = managePath)}
          style={{
            fontSize: fontSize.xs,
            color: "#0D9488",
            background: "none",
            border: "none",
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          新增 / 管理渠道 →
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
    </div>
  );
}

function TeamSubTabs({
  team,
  task,
  onToggleManagedMode,
  subTab: controlledSubTab,
  onSubTabChange,
}: {
  team: any;
  task?: any;
  onToggleManagedMode: (v: boolean) => void;
  subTab?: TeamSubTab;
  onSubTabChange?: (t: TeamSubTab) => void;
}) {
  const [innerSubTab, setInnerSubTab] = useState<TeamSubTab>("overview");
  const subTab = controlledSubTab ?? innerSubTab;
  const setSubTab = onSubTabChange ?? setInnerSubTab;
  const queryClient = useQueryClient();
  const [settingError, setSettingError] = useState<string | null>(null);

  const reuseMutation = useMutation({
    mutationFn: (next: boolean) =>
      teamsApi.update(team.id, { reuseSession: next }),
    onSuccess: () => {
      setSettingError(null);
      queryClient.invalidateQueries({ queryKey: ["team", team.id] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
    },
    onError: (err) =>
      setSettingError(isApiError(err) ? err.message : "更新失败"),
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
      <div
        style={{
          display: "flex",
          borderBottom: `1px solid ${neutral[200]}`,
          backgroundColor: neutral[50],
          flexShrink: 0,
          overflowX: "auto",
        }}
      >
        {[
          { key: "overview" as const, label: "概览" },
          { key: "members" as const, label: "成员" },
          { key: "channels" as const, label: "渠道" },
          { key: "memories" as const, label: "记忆" },
          { key: "stats" as const, label: "统计" },
        ].map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => {
              setSettingError(null);
              setSubTab(tab.key);
            }}
            style={subTabStyle(subTab === tab.key)}
          >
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
          padding: `${space.md}px ${space.lg}px`,
          display: "flex",
          flexDirection: "column",
          gap: space.lg,
        }}
      >
        {/*
          跨子页提示条：成员子页的「已移出团队」等操作结果必须在这里也能看到。
          原先只在概览子页内渲染 settingError，成员子页踢人成功后是一点反馈都没有
          （操作确实生效，但用户以为没反应）。放在滚动区顶部，各子页共享。
        */}
        {settingError && subTab !== "overview" && (
          <div
            role="status"
            data-testid="team-subtab-notice"
            style={{
              padding: `${space.xs}px ${space.sm}px`,
              borderRadius: radius.sm,
              backgroundColor: "rgba(13,148,136,0.08)",
              border: "1px solid rgba(13,148,136,0.22)",
              color: "var(--color-accent-text)",
              fontSize: fontSize.xs,
              lineHeight: 1.5,
            }}
          >
            {settingError}
          </div>
        )}
        {subTab === "overview" && (
          <div
            style={{ display: "flex", flexDirection: "column", gap: space.md }}
          >
            <div
              style={{
                padding: `${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
              }}
            >
              <div
                style={{
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  color: neutral[700],
                  marginBottom: space.sm,
                }}
              >
                团队信息
              </div>
              <div
                style={{
                  fontSize: fontSize.md,
                  fontWeight: 600,
                  color: neutral[900],
                }}
              >
                {team?.name ?? "未命名团队"}
              </div>
              {team?.description && (
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    marginTop: space.xs,
                    lineHeight: 1.6,
                  }}
                >
                  {team.description}
                </div>
              )}
            </div>
            <div
              style={{
                padding: `${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
              }}
            >
              <div
                style={{
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  color: neutral[700],
                  marginBottom: space.sm,
                }}
              >
                主 Agent（团队 Leader）
              </div>
              {mainMember ? (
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
                        fontSize: fontSize.md,
                        fontWeight: 600,
                        color: neutral[800],
                      }}
                    >
                      {mainMember.alias ?? mainMember.agent?.name ?? "未命名"}
                    </div>
                    <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                      {roles[toRoleKey(mainMember.agent?.role)]?.label ??
                        "开发者"}
                    </div>
                  </div>
                  <span
                    style={{
                      fontSize: 10,
                      color: "#FFF",
                      backgroundColor: "#F59E0B",
                      padding: "0 5px",
                      borderRadius: radius.pill,
                      fontWeight: 700,
                      flexShrink: 0,
                    }}
                  >
                    ★ 主 Agent
                  </span>
                </div>
              ) : (
                <div style={{ fontSize: fontSize.sm, color: neutral[400] }}>
                  未指定主 Agent
                </div>
              )}
            </div>
            <div
              style={{
                padding: `${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
              }}
            >
              <div
                style={{
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  color: neutral[700],
                  marginBottom: space.sm,
                }}
              >
                <TeamRuntimeConfig team={team} />
                会话设置
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  padding: `${space.xs}px 0`,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: fontSize.sm,
                      fontWeight: 600,
                      color: neutral[700],
                    }}
                  >
                    托管模式
                  </div>
                  <div
                    style={{
                      fontSize: fontSize.xs,
                      color: neutral[400],
                      lineHeight: 1.5,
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
                      (team?.managedMode ?? false) ? "#0D9488" : neutral[300],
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
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  padding: `${space.xs}px 0`,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: fontSize.sm,
                      fontWeight: 600,
                      color: neutral[700],
                    }}
                  >
                    完成后重置会话
                  </div>
                  <div
                    style={{
                      fontSize: fontSize.xs,
                      color: neutral[400],
                      lineHeight: 1.5,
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
                    backgroundColor: !reuseSession ? "#0D9488" : neutral[300],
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
              {settingError && (
                <div
                  role="alert"
                  style={{
                    fontSize: fontSize.xs,
                    color: "var(--color-danger-text)",
                  }}
                >
                  {settingError}
                </div>
              )}
              <div style={{ marginTop: space.sm }}>
                <TeamMemoryCard
                  team={team}
                  taskResetAfterComplete={task?.resetAfterComplete ?? null}
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                (window.location.href = `/tasks/new?teamId=${team?.id ?? ""}`)
              }
              style={{
                padding: `${space.sm}px ${space.lg}px`,
                borderRadius: radius.md,
                border: "none",
                backgroundColor: "#0D9488",
                color: "#FFF",
                fontSize: fontSize.sm,
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              创建任务
            </button>
            <button
              type="button"
              onClick={() =>
                (window.location.href = `/teams/${team?.id ?? ""}/tasks`)
              }
              style={{
                fontSize: fontSize.xs,
                color: "#0D9488",
                background: "none",
                border: "none",
                cursor: "pointer",
                fontFamily: fontFamily.body,
                alignSelf: "flex-start",
              }}
            >
              历史任务 →
            </button>
            <div
              style={{
                fontSize: 10,
                color: neutral[400],
                textAlign: "center",
                lineHeight: 1.5,
              }}
            >
              成员的新增/移除/模型与节点配置在「成员」子页
            </div>
          </div>
        )}
        {subTab === "members" && (
          <TeamMembersTab
            team={team}
            onToast={(text) => setSettingError(text)}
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
/* 计划状态块（todo12：DB 真值源 GET /tasks/:id/plan，文件仅展示）       */
/* ------------------------------------------------------------------ */
/** GET /tasks/:id/plan 响应（todo11：status 为 DB plans.status 真值）。 */
interface PlanStatusResponse {
  plan: {
    status?: string | null;
    confirmedBy?: string | null;
    confirmedAt?: string | null;
    finalizedBy?: string | null;
    finalizedAt?: string | null;
    rejectReason?: string | null;
    frozenVersion?: string | null;
    frozenHash?: string | null;
  } | null;
  status: string | null;
  source?: string;
  warning?: string;
}

/** 计划五态徽标（草稿灰 / 修订中灰 / 待定稿琥珀闪烁 / 待执行琥珀闪烁 / 执行中蓝 / 完成绿；DB 状态映射。draft 为初始行零轮次，用草稿而非修订中，避免未评审即显示修订中误导）。 */
const PLAN_STATUS_BADGE: Record<
  string,
  { label: string; color: string; bg: string; border: string; flash: boolean }
> = {
  draft: {
    label: "草稿",
    color: neutral[500],
    bg: neutral[100],
    border: neutral[200],
    flash: false,
  },
  reviewing: {
    label: "修订中",
    color: neutral[500],
    bg: neutral[100],
    border: neutral[200],
    flash: false,
  },
  rejected: {
    label: "修订中",
    color: neutral[500],
    bg: neutral[100],
    border: neutral[200],
    flash: false,
  },
  pending_final: {
    label: "待定稿",
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.28)",
    flash: true,
  },
  approved: {
    label: "待执行",
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.28)",
    flash: true,
  },
  executing: {
    label: "执行中",
    color: "#0D9488",
    bg: "rgba(13,148,136,0.08)",
    border: "rgba(13,148,136,0.22)",
    flash: false,
  },
  completed: {
    label: "完成",
    color: "var(--color-success-text)",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.28)",
    flash: false,
  },
};
const PLAN_STATUS_UNKNOWN = {
  label: "未知",
  color: neutral[500],
  bg: neutral[100],
  border: neutral[200],
  flash: false,
};

/** 评审轮次账本前端最小镜像（只读解析展示用；写口径见服务端 review-round-ledger.ts）。 */
interface RoundLedgerView {
  round: number;
  version: string;
  hash: string;
  expected: string[];
  received: Record<
    string,
    { verdict?: string; msgId?: string; version?: string }
  >;
  /** 归档回执（版本 ≠ 当前轮次版本的过期回执，仅备查；UI 归档入口数据源）。 */
  superseded: Array<{
    member?: string;
    verdict?: string;
    msgId?: string;
    version?: string;
  }>;
}
/** issue 描述内机器段分隔符（逐字节对齐服务端 REVIEW_ROUND_DELIMITER）。 */
const REVIEW_ROUND_DELIMITER = "<!-- REVIEW-ROUND-JSON -->";
function parseRoundLedger(description: unknown): RoundLedgerView | null {
  if (
    typeof description !== "string" ||
    !description.includes(REVIEW_ROUND_DELIMITER)
  )
    return null;
  const tail = description.slice(
    description.indexOf(REVIEW_ROUND_DELIMITER) + REVIEW_ROUND_DELIMITER.length,
  );
  const m = /```json\s*([\s\S]*?)```/.exec(tail);
  if (!m) return null;
  try {
    const raw = JSON.parse(m[1]) as Partial<RoundLedgerView> & {
      schemaVersion?: unknown;
      planVersion?: { version?: unknown; hash?: unknown };
      superseded?: unknown;
    };
    if (raw?.schemaVersion !== 1 || typeof raw?.round !== "number") return null;
    if (
      !Array.isArray(raw?.expected) ||
      typeof raw?.received !== "object" ||
      !raw?.received
    )
      return null;
    const version =
      typeof raw?.planVersion?.version === "string"
        ? raw.planVersion.version
        : "v?";
    const hash =
      typeof raw?.planVersion?.hash === "string" ? raw.planVersion.hash : "";
    const superseded = Array.isArray(raw?.superseded)
      ? (raw.superseded as RoundLedgerView["superseded"])
      : [];
    return {
      round: raw.round,
      version,
      hash,
      expected: raw.expected as string[],
      received: raw.received as RoundLedgerView["received"],
      superseded,
    };
  } catch {
    return null;
  }
}
function shortMemberId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 10)}…` : id;
}

/**
 * 计划状态块（计划 Tab 顶部）：状态徽 + 版本轮次行 + 轮次进度条（缺席点名）
 * + pending_final 态成员定稿按钮（二次确认）+ approved 态成员确认按钮（二次确认）
 * + executing 态执行清单（issue 聚合）。
 * 状态一律读 GET /tasks/:id/plan（DB 真值）；文件列表仅展示，不参与状态判定。
 */
function PlanStatusBlock({
  taskId,
  team,
  agents,
  issuesQuery,
}: {
  taskId: string;
  team: any;
  agents: any[];
  issuesQuery: any;
}) {
  const queryClient = useQueryClient();
  const viewer = useAuthStore((s: any) => s.user);
  /** 成员可见性：与会话页成员操作同口径（登录用户即成员上下文；未登录不展示确认入口）。 */
  const isMember = !!viewer?.id;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [skipOpen, setSkipOpen] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);
  /** 归档入口展开态（默认收起，点击可达旧轮次回执）。 */
  const [showArchive, setShowArchive] = useState(false);

  const planQuery = useQuery({
    queryKey: ["task", taskId, "plan"],
    queryFn: () => api.get<PlanStatusResponse>(`/tasks/${taskId}/plan`),
    enabled: !!taskId,
    // 错误态暂停轮询：权限不足等失败交给 isError 分支呈现，不再无脑重试刷屏。
    refetchInterval: (query) =>
      query.state.status === "error" ? false : 10_000,
  });
  const status: string | null =
    planQuery.data?.status ?? planQuery.data?.plan?.status ?? null;
  const badge =
    (status ? PLAN_STATUS_BADGE[status] : undefined) ?? PLAN_STATUS_UNKNOWN;

  const confirmMutation = useMutation({
    mutationFn: () => api.post(`/tasks/${taskId}/plan/confirm`, {}),
    onSuccess: () => {
      setConfirmError(null);
      setConfirmOpen(false);
      queryClient.invalidateQueries({ queryKey: ["task", taskId, "plan"] });
    },
    onError: (err) =>
      setConfirmError(isApiError(err) ? err.message : "确认失败"),
  });

  const finalizeMutation = useMutation({
    mutationFn: () =>
      api.post(`/tasks/${taskId}/plan/confirm`, { action: "finalize" }),
    onSuccess: () => {
      setFinalizeError(null);
      setFinalizeOpen(false);
      queryClient.invalidateQueries({ queryKey: ["task", taskId, "plan"] });
    },
    onError: (err) =>
      setFinalizeError(isApiError(err) ? err.message : "确认定稿失败"),
  });

  /** 草稿/评审中态的人工出口：跳过评审直接确认执行（后端 skipReview，需 tasks.edit 权限）。 */
  const skipMutation = useMutation({
    mutationFn: () =>
      api.post(`/tasks/${taskId}/plan/confirm`, {
        action: "confirm",
        skipReview: true,
      }),
    onSuccess: () => {
      setSkipError(null);
      setSkipOpen(false);
      queryClient.invalidateQueries({ queryKey: ["task", taskId, "plan"] });
    },
    onError: (err) =>
      setSkipError(isApiError(err) ? err.message : "跳过评审确认失败"),
  });

  /** 轮次账本：从 issue 描述机器段聚合，取最高轮次（同轮取回执最多者）。 */
  const issues: any[] = issuesQuery?.data?.items ?? [];
  let ledger: RoundLedgerView | null = null;
  /** 归档回执聚合：遍历全部 issue 账本的 superseded，按轮次倒序（旧轮次可达）。 */
  const archived: Array<{
    member: string;
    verdict?: string;
    msgId?: string;
    version?: string;
    round: number;
  }> = [];
  const seenArchive = new Set<string>();
  for (const it of issues) {
    const parsed = parseRoundLedger(
      (it as { description?: unknown })?.description,
    );
    if (!parsed) continue;
    for (const s of parsed.superseded ?? []) {
      const member = typeof s?.member === "string" ? s.member : "";
      const key = `${parsed.round}:${member}:${s?.msgId ?? ""}`;
      if (!member || seenArchive.has(key)) continue;
      seenArchive.add(key);
      archived.push({
        member,
        verdict: s?.verdict,
        msgId: s?.msgId,
        version: s?.version,
        round: parsed.round,
      });
    }
    const parsedN = Object.keys(parsed.received ?? {}).length;
    const curN = ledger ? Object.keys(ledger.received ?? {}).length : -1;
    if (
      !ledger ||
      parsed.round > ledger.round ||
      (parsed.round === ledger.round && parsedN > curN)
    )
      ledger = parsed;
  }
  archived.sort((a, b) => b.round - a.round);
  const expected: string[] = ledger?.expected ?? [];
  const receivedKeys = Object.keys(ledger?.received ?? {});
  const receivedN = receivedKeys.length;
  const expectedN = expected.length;
  const missing = expected.filter((m) => !receivedKeys.includes(m));
  const nameOf = (id: string): string => {
    const tm = (team?.members ?? []).find((m: any) => m?.id === id);
    if (tm) return tm.alias ?? tm.agent?.name ?? shortMemberId(id);
    const ag = (agents ?? []).find((a: any) => (a?.instanceId ?? a?.id) === id);
    if (ag) return ag.name ?? shortMemberId(id);
    return shortMemberId(id);
  };
  /** 版本轮次行：vX·RX·n/N（版本号/轮次/已收回执/期望评审人）。 */
  const versionLine = ledger
    ? `${ledger.version}·R${ledger.round}·${receivedN}/${expectedN}`
    : "暂无评审轮次";
  /** 定稿按钮仅 pending_final + 成员上下文渲染（隐藏而非禁用）。 */
  const showFinalize = status === "pending_final" && isMember;
  /** 确认按钮仅 approved + 成员上下文渲染（隐藏而非禁用）。 */
  const showConfirm = status === "approved" && isMember;
  /** 人工逃生口：draft/reviewing + 成员上下文（评审链路走不通时仍能把计划推进）。 */
  const showSkipReview =
    (status === "draft" || status === "reviewing") && isMember;
  const progressPct =
    expectedN > 0 ? Math.round((receivedN / expectedN) * 100) : 0;
  const serverFrozenHash = planQuery.data?.plan?.frozenHash;
  const frozenHash: string | null =
    (typeof serverFrozenHash === "string" && serverFrozenHash
      ? serverFrozenHash
      : null) ?? (ledger?.hash ? ledger.hash : null);
  const serverFrozenVersion = planQuery.data?.plan?.frozenVersion;
  const frozenVersion: string | null =
    typeof serverFrozenVersion === "string" && serverFrozenVersion
      ? serverFrozenVersion
      : null;

  return (
    <>
      <div
        data-testid="plan-status-block"
        style={{
          padding: `${space.md}px ${space.lg}px`,
          borderRadius: radius.md,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          display: "flex",
          flexDirection: "column",
          gap: space.sm,
        }}
      >
        <style>{`@keyframes plan-badge-flash {0%,100%{opacity:1}50%{opacity:.45}}`}</style>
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
              fontSize: fontSize.sm,
              fontWeight: 600,
              color: neutral[700],
            }}
          >
            计划状态
          </span>
          {planQuery.isPending ? (
            <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
              加载中…
            </span>
          ) : (
            <span
              style={{ display: "flex", alignItems: "center", gap: space.xs }}
            >
              <span
                data-testid="plan-status-badge"
                data-status={status ?? "unknown"}
                style={{
                  fontSize: fontSize.xs,
                  fontWeight: 600,
                  color: badge.color,
                  backgroundColor: badge.bg,
                  border: `1px solid ${badge.border}`,
                  padding: "1px 8px",
                  borderRadius: radius.pill,
                  whiteSpace: "nowrap",
                  animation: badge.flash
                    ? "plan-badge-flash 1.2s ease-in-out infinite"
                    : undefined,
                }}
              >
                {badge.label}
              </span>
              {frozenVersion ? (
                <span
                  data-testid="plan-frozen-version"
                  title={`冻结版本号 ${frozenVersion}`}
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[700],
                    fontFamily: fontFamily.mono,
                    whiteSpace: "nowrap",
                    fontWeight: 600,
                  }}
                >
                  {frozenVersion}
                </span>
              ) : null}
              {frozenHash ? (
                <span
                  data-testid="plan-frozen-hash"
                  title={`冻结版本哈希 ${frozenHash}`}
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    fontFamily: fontFamily.mono,
                    whiteSpace: "nowrap",
                  }}
                >
                  #{frozenHash}
                </span>
              ) : null}
            </span>
          )}
        </div>
        {planQuery.isError ? (
          <div style={{ fontSize: fontSize.xs, color: neutral[400] }}>
            计划状态暂不可用（文件列表仅展示，不代表状态）
          </div>
        ) : (
          <div
            data-testid="plan-version-line"
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              fontFamily: fontFamily.mono,
            }}
          >
            {versionLine}
          </div>
        )}
        {ledger ? (
          <div
            data-testid="plan-round-progress"
            data-received={receivedN}
            data-expected={expectedN}
            style={{ display: "flex", flexDirection: "column", gap: space.xs }}
          >
            <div
              style={{
                height: 6,
                borderRadius: radius.pill,
                backgroundColor: neutral[100],
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${progressPct}%`,
                  borderRadius: radius.pill,
                  backgroundColor: "#0D9488",
                }}
              />
            </div>
            <div
              style={{
                fontSize: fontSize.xs,
                color: neutral[500],
                lineHeight: 1.6,
              }}
            >
              {missing.length > 0
                ? `待 ${missing.map(nameOf).join("、")} 回执（${receivedN}/${expectedN}）`
                : expectedN > 0
                  ? `已收齐 ${expectedN}/${expectedN}，可修订`
                  : "暂无评审人"}
            </div>
          </div>
        ) : (
          <>
            <div style={{ fontSize: fontSize.xs, color: neutral[400] }}>
              暂无评审轮次账本（派发评审后自动出现）
            </div>
            {status === "draft" ? (
              <div
                data-testid="plan-review-pending"
                style={{
                  fontSize: fontSize.xs,
                  color: neutral[500],
                  lineHeight: 1.6,
                  padding: `${space.xs}px ${space.sm}px`,
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.sm,
                  backgroundColor: neutral[50],
                }}
              >
                等待主 Agent 派发评审：首轮评审派发后，评审轮次账本将自动出现
              </div>
            ) : null}
          </>
        )}
        {archived.length > 0 && (
          <div
            data-testid="plan-archive-block"
            style={{ display: "flex", flexDirection: "column", gap: space.xs }}
          >
            <button
              type="button"
              data-testid="plan-archive-toggle"
              data-count={archived.length}
              onClick={() => setShowArchive((v) => !v)}
              style={{
                alignSelf: "flex-start",
                padding: `2px ${space.sm}px`,
                borderRadius: radius.pill,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[500],
                fontSize: fontSize.xs,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              {showArchive ? "收起归档回执" : `归档回执（${archived.length}）`}
            </button>
            {showArchive && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: space.xs,
                }}
              >
                {archived.map((a) => (
                  <div
                    key={`${a.round}:${a.member}:${a.msgId ?? ""}`}
                    data-testid="plan-archive-item"
                    data-member={a.member}
                    data-version={a.version ?? ""}
                    data-round={a.round}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      fontSize: fontSize.xs,
                      color: neutral[500],
                      padding: `${space.xs}px ${space.sm}px`,
                      border: `1px solid ${neutral[200]}`,
                      borderRadius: radius.sm,
                      backgroundColor: neutral[50],
                    }}
                  >
                    <span
                      style={{ fontFamily: fontFamily.mono, flexShrink: 0 }}
                    >
                      R{a.round}·{a.version ?? "v?"}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {nameOf(a.member)}
                    </span>
                    <span style={{ flexShrink: 0, fontWeight: 600 }}>
                      {a.verdict ?? ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {showFinalize && (
          <button
            type="button"
            data-testid="plan-finalize-btn"
            disabled={finalizeMutation.isPending}
            onClick={() => {
              setFinalizeError(null);
              setFinalizeOpen(true);
            }}
            style={{
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              border: "none",
              backgroundColor: "#0D9488",
              color: "#FFF",
              fontSize: fontSize.sm,
              fontWeight: 600,
              cursor: finalizeMutation.isPending ? "default" : "pointer",
              opacity: finalizeMutation.isPending ? 0.6 : 1,
              fontFamily: fontFamily.body,
            }}
          >
            {finalizeMutation.isPending ? "定稿中…" : "确认定稿"}
          </button>
        )}
        {showConfirm && (
          <button
            type="button"
            data-testid="plan-confirm-btn"
            disabled={confirmMutation.isPending}
            onClick={() => {
              setConfirmError(null);
              setConfirmOpen(true);
            }}
            style={{
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              border: "none",
              backgroundColor: "#0D9488",
              color: "#FFF",
              fontSize: fontSize.sm,
              fontWeight: 600,
              cursor: confirmMutation.isPending ? "default" : "pointer",
              opacity: confirmMutation.isPending ? 0.6 : 1,
              fontFamily: fontFamily.body,
            }}
          >
            {confirmMutation.isPending ? "确认中…" : "确认开始执行"}
          </button>
        )}
        {showSkipReview && (
          <button
            type="button"
            data-testid="plan-skip-review-btn"
            disabled={skipMutation.isPending}
            onClick={() => {
              setSkipError(null);
              setSkipOpen(true);
            }}
            style={{
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              border: `1px solid #0D9488`,
              backgroundColor: "rgba(13,148,136,0.08)",
              color: "#0D9488",
              fontSize: fontSize.sm,
              fontWeight: 600,
              cursor: skipMutation.isPending ? "default" : "pointer",
              opacity: skipMutation.isPending ? 0.6 : 1,
              fontFamily: fontFamily.body,
            }}
          >
            {skipMutation.isPending ? "推进中…" : "跳过评审，直接确认执行"}
          </button>
        )}
        {confirmError && (
          <div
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
            {confirmError}
          </div>
        )}
        {finalizeError && (
          <div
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
            {finalizeError}
          </div>
        )}
        {skipError && (
          <div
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
            {skipError}
          </div>
        )}
      </div>
      {/* 二次确认：复用 ConfirmDialog（非危险走青色确认），遮罩/Esc 关闭对齐既有模式 */}
      <ConfirmDialog
        open={finalizeOpen}
        testid="plan-finalize"
        danger={false}
        title="确认定稿"
        description="确认后计划进入已定稿待执行态（pending_final → approved）。开始执行另需用户二次确认，该操作不可撤销。"
        confirmLabel="确认定稿"
        pendingLabel="定稿中…"
        submitting={finalizeMutation.isPending}
        onClose={() => {
          if (!finalizeMutation.isPending) setFinalizeOpen(false);
        }}
        onConfirm={() => finalizeMutation.mutate()}
      />
      <ConfirmDialog
        open={confirmOpen}
        testid="plan-confirm"
        danger={false}
        title="确认开始执行"
        description="确认后计划进入执行态（approved → executing），PM 将续推执行任务。该操作不可撤销。"
        confirmLabel="确认开始执行"
        pendingLabel="确认中…"
        submitting={confirmMutation.isPending}
        onClose={() => {
          if (!confirmMutation.isPending) setConfirmOpen(false);
        }}
        onConfirm={() => confirmMutation.mutate()}
      />
      <ConfirmDialog
        open={skipOpen}
        testid="plan-skip-review"
        danger={true}
        title="跳过评审，直接确认执行"
        description="评审尚未收敛时的人工出口：计划将跳过评审与定稿，直接从草稿/评审中进入执行态（→ executing），并留痕「人工跳过评审」。该操作不可撤销。"
        confirmLabel="跳过并开始执行"
        pendingLabel="推进中…"
        submitting={skipMutation.isPending}
        onClose={() => {
          if (!skipMutation.isPending) setSkipOpen(false);
        }}
        onConfirm={() => skipMutation.mutate()}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 任务子 Tab                                                          */
/* ------------------------------------------------------------------ */
/** opencode todo 步骤项（对齐 GET /tasks/:id/plan-steps → steps[]）。 */
export interface PlanStepItem {
  id?: string;
  content: string;
  /** pending | in_progress | completed | cancelled（未知状态按未完成渲染）。 */
  status: string;
  priority?: string;
}

type TaskSubTab = "status" | "plan" | "output" | "triggers";

/** 任务优先级中文标签（对齐 tasks/new 与 teams/[id]/tasks 既有映射）。 */
const TASK_PRIORITY_LABEL: Record<string, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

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
    queryFn: async () => {
      const [byTask, byTeam] = await Promise.all([
        taskId
          ? api.get<TriggersResponse>("/triggers", {
              query: { taskId, page: 1, pageSize: 100 },
            })
          : Promise.resolve(null),
        api.get<TriggersResponse>("/triggers", {
          query: { teamId, page: 1, pageSize: 100 },
        }),
      ]);
      const seen = new Set<string>();
      const items = [...(byTask?.items ?? []), ...(byTeam?.items ?? [])].filter(
        (t) => {
          if (seen.has(t.id)) return false;
          seen.add(t.id);
          return true;
        },
      );
      return { items, total: items.length, page: 1, pageSize: 100 };
    },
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
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <span
          style={{
            fontSize: fontSize.sm,
            fontWeight: 600,
            color: neutral[700],
          }}
        >
          触发器
        </span>
        <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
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

/** 计划类产出物列表项（服务端 toArtifactListItem 含 category/updatedAt；web 共享类型暂未收敛，此处局部扩展）。 */
export interface PlanArtifactItem extends ArtifactItem {
  category?: string | null;
}

/** 计划文档卡统一行：本地文件 | 计划类产出物（按更新时间倒序合并渲染）。 */
export type PlanContentRow =
  | { kind: "file"; key: string; updatedAt: string; file: PlanDocContent }
  | {
      kind: "artifact";
      key: string;
      updatedAt: string;
      artifact: PlanArtifactItem;
    };

function TaskSubTabs({
  team,
  task,
  taskId,
  artifactsQuery,
  planArtifactsQuery,
  issuesQuery,
  agents,
  onEditTaskInfo,
  onOpenArtifacts,
  onOpenIssues,
  onOpenIssueDetail,
  onOpenArtifactDoc,
  onUploadPlanDoc,
  planDocsQuery,
  planStepsQuery,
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
  planArtifactsQuery?: any;
  issuesQuery: any;
  agents: any[];
  onEditTaskInfo: () => void;
  onOpenArtifacts: () => void;
  onOpenIssues: () => void;
  onOpenIssueDetail?: (issueId: string) => void;
  onOpenArtifactDoc?: (artifact: ArtifactItem) => void;
  /** 上传计划文件（写进任务目录 .opencode/plans/）；缺省则不显示上传入口。 */
  onUploadPlanDoc?: () => void;
  /** 计划文档查询（GET tasks/:id/plan-docs，由会话页提供并轮询）。 */
  planDocsQuery?: any;
  /** 执行步骤查询（GET /tasks/:id/plan-steps，由会话页提供，30s 轮询）。 */
  planStepsQuery?: any;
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
  /** 计划文档 Modal 选中的文件（null=关闭；正文随列表已下发，打开即渲染）。 */
  const [planDoc, setPlanDoc] = useState<PlanDocContent | null>(null);
  /** 计划类产出物弹窗（点击「产出物 · vN」行内联预览，不再跳文档站）。 */
  const [planArtifact, setPlanArtifact] = useState<PlanArtifactItem | null>(
    null,
  );
  /**
   * 计划文档列表：来自 `GET /tasks/:id/plan-docs`——任务目录 `.opencode/plans/*.md`
   * 的实时同步（agent 写的 / 用户上传的），vteam 不维护计划状态。
   */
  const planFiles: PlanDocContent[] = planDocsQuery?.data?.files ?? [];
  const planDocsDegraded: boolean = planDocsQuery?.data?.degraded ?? false;
  const planDocsPending: boolean = !!planDocsQuery?.isPending;
  /** 计划类产出物（category=计划，由会话页 planArtifactsQuery 提供，30s 轮询）。 */
  const planArtifactItems: PlanArtifactItem[] =
    planArtifactsQuery?.data?.items ?? [];
  const planArtifactsPending: boolean = !!planArtifactsQuery?.isPending;
  /**
   * 计划文档卡统一列表 = 本地计划文件 + 计划类产出物，按更新时间倒序。
   * 文件用 files[].updatedAt，产出物用 items[].updatedAt；非法时间沉底。
   */
  const planContentRows: PlanContentRow[] = [
    ...planFiles.map((f): PlanContentRow => ({
      kind: "file",
      key: `file:${f.name}`,
      updatedAt: f.updatedAt,
      file: f,
    })),
    ...planArtifactItems.map((a): PlanContentRow => ({
      kind: "artifact",
      key: `artifact:${a.id}`,
      updatedAt: a.updatedAt,
      artifact: a,
    })),
  ].sort((x, y) => {
    const tx = new Date(x.updatedAt).getTime();
    const ty = new Date(y.updatedAt).getTime();
    if (Number.isFinite(tx) && Number.isFinite(ty)) return ty - tx;
    if (Number.isFinite(ty)) return 1;
    if (Number.isFinite(tx)) return -1;
    return 0;
  });
  const planContentPending: boolean = planDocsPending || planArtifactsPending;
  const planDocTotal = planContentRows.length;
  /** 执行步骤（opencode todo 只读透传；degraded 时 steps 为空并提示不可用）。 */
  const planSteps: PlanStepItem[] = planStepsQuery?.data?.steps ?? [];
  const planStepsDegraded: boolean = planStepsQuery?.data?.degraded ?? false;
  const planStepsPending: boolean = !!planStepsQuery?.isPending;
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
      <div
        style={{
          display: "flex",
          borderBottom: `1px solid ${neutral[200]}`,
          backgroundColor: neutral[50],
          flexShrink: 0,
          overflowX: "auto",
        }}
      >
        {[
          {
            key: "status" as const,
            label: "状态",
            badge: null as string | null,
          },
          {
            key: "plan" as const,
            label: "计划",
            badge: planDocTotal ? String(planDocTotal) : null,
          },
          {
            key: "output" as const,
            label: "产出",
            badge: artifactsQuery.data?.total
              ? String(artifactsQuery.data.total)
              : null,
          },
          {
            key: "triggers" as const,
            label: "触发",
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
            style={subTabStyle(subTab === tab.key)}
          >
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
                  marginLeft: space.xs,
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
          padding: `${space.md}px ${space.lg}px`,
          display: "flex",
          flexDirection: "column",
          gap: space.lg,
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
                padding: `${space.md}px ${space.lg}px`,
                borderRadius: radius.md,
                backgroundColor: isCurrent
                  ? "rgba(13,148,136,0.06)"
                  : "var(--color-surface)",
                border: `1px solid ${isCurrent ? "rgba(13,148,136,0.14)" : neutral[200]}`,
              }}
            >
              {/*
                当前聚焦任务的可测试锚点：/chat 下旧顶栏「当前任务胶囊」
                （team-session-current-task）因 embedded 模式不再渲染，
                聚焦任务改由右栏状态卡承载 —— 这里提供同职责的 taskId 锚点供 e2e 断言。
              */}
              <div
                style={{
                  fontSize: fontSize.md,
                  fontWeight: 600,
                  color: neutral[800],
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={task.title}
                data-testid="panel-task-title"
                data-task-id={taskId}
              >
                {task.title}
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
                    gridTemplateColumns: "1fr 1fr 1fr",
                    gap: space.sm,
                    borderTop: `1px dashed ${neutral[200]}`,
                    paddingTop: space.sm,
                    fontSize: 11,
                  }}
                >
                  {statusMetaRows.map((r) => (
                    <div key={r.label} style={{ minWidth: 0 }}>
                      <div style={{ color: neutral[400] }}>{r.label}</div>
                      <div
                        style={{
                          marginTop: 2,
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
        {subTab === "plan" && (
          <div
            style={{
              position: "relative",
              display: "flex",
              flexDirection: "column",
              gap: space.lg,
            }}
          >
            {/* 计划状态（DB 真值源 GET tasks/:id/plan；文件列表仅展示，不参与状态判定） */}
            <PlanStatusBlock
              taskId={taskId}
              team={team}
              agents={agents}
              issuesQuery={issuesQuery}
            />
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: space.sm,
                }}
              >
                <span
                  style={{
                    fontSize: fontSize.sm,
                    fontWeight: 600,
                    color: neutral[700],
                  }}
                >
                  计划文档
                </span>
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.sm,
                  }}
                >
                  <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
                    {planDocTotal} 个
                  </span>
                  <button
                    type="button"
                    data-testid="plan-doc-upload"
                    disabled={!onUploadPlanDoc}
                    onClick={onUploadPlanDoc}
                    title="上传 Markdown 到任务目录 .opencode/plans/（agent 同目录可读）"
                    style={{
                      padding: "2px 8px",
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[600],
                      fontSize: fontSize.xs,
                      cursor: onUploadPlanDoc ? "pointer" : "not-allowed",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    上传
                  </button>
                </span>
              </div>
              {planContentPending ? (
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
              ) : planDocsQuery?.isError || planArtifactsQuery?.isError ? (
                <div
                  data-testid="plan-docs-error"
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
                  {planDocsQuery?.isError && isApiError(planDocsQuery.error)
                    ? planDocsQuery.error.message
                    : planArtifactsQuery?.isError &&
                        isApiError(planArtifactsQuery.error)
                      ? planArtifactsQuery.error.message
                      : "计划文档加载失败"}
                </div>
              ) : planDocsDegraded && planContentRows.length === 0 ? (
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
                  暂不可用（主 Agent 会话未建立或 worker 离线）
                </div>
              ) : planContentRows.length === 0 ? (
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
                  暂无计划内容
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.xs,
                  }}
                >
                  {planContentRows.map((row) => {
                    if (row.kind === "artifact") {
                      const a = row.artifact;
                      const body = (
                        <>
                          <span
                            aria-hidden
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: "50%",
                              backgroundColor: "#2563EB",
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
                                display: "flex",
                                alignItems: "center",
                                gap: space.xs,
                                minWidth: 0,
                              }}
                            >
                              <span
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                  fontWeight: 500,
                                }}
                              >
                                {a.title ?? a.id}
                              </span>
                              <span
                                style={{
                                  fontSize: 10,
                                  color: "#1D4ED8",
                                  backgroundColor: "rgba(37,99,235,0.08)",
                                  border: "1px solid rgba(37,99,235,0.22)",
                                  padding: "0 5px",
                                  borderRadius: radius.pill,
                                  fontWeight: 600,
                                  flexShrink: 0,
                                  whiteSpace: "nowrap",
                                }}
                              >
                                产出物 · v{a.currentVersion}
                              </span>
                            </span>
                            <span style={{ fontSize: 10, color: neutral[400] }}>
                              {planDocUpdatedLabel(a.updatedAt)}
                              {a.acceptedFlag ? " · 已验收" : ""}
                            </span>
                          </span>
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
                      return (
                        <button
                          key={row.key}
                          type="button"
                          data-testid={`plan-artifact-row-${a.id}`}
                          title="点击查看内容"
                          onClick={() => setPlanArtifact(a)}
                          style={{
                            ...rowStyle,
                            cursor: "pointer",
                            textAlign: "left",
                            fontFamily: fontFamily.body,
                          }}
                        >
                          {body}
                        </button>
                      );
                    }
                    const f = row.file;
                    return (
                      <button
                        key={row.key}
                        type="button"
                        data-testid={`plan-doc-row-${f.name}`}
                        title="点击查看全文"
                        onClick={() => setPlanDoc(f)}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.sm,
                          width: "100%",
                          boxSizing: "border-box",
                          fontSize: fontSize.sm,
                          color: neutral[700],
                          padding: `${space.xs}px ${space.sm}px`,
                          border: `1px solid ${neutral[200]}`,
                          borderRadius: radius.md,
                          backgroundColor: "var(--color-surface)",
                          cursor: "pointer",
                          textAlign: "left",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        <span
                          aria-hidden
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: "50%",
                            backgroundColor: "#0D9488",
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
                              display: "flex",
                              alignItems: "center",
                              gap: space.xs,
                              minWidth: 0,
                            }}
                          >
                            <span
                              style={{
                                flex: 1,
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                fontWeight: 500,
                              }}
                            >
                              {f.name}
                            </span>
                            <span
                              style={{
                                fontSize: 10,
                                color: "#0D9488",
                                backgroundColor: "rgba(13,148,136,0.08)",
                                border: "1px solid rgba(13,148,136,0.22)",
                                padding: "0 5px",
                                borderRadius: radius.pill,
                                fontWeight: 600,
                                flexShrink: 0,
                                whiteSpace: "nowrap",
                              }}
                            >
                              本地文件
                            </span>
                          </span>
                          <span style={{ fontSize: 10, color: neutral[400] }}>
                            {planDocUpdatedLabel(f.updatedAt)}
                            {f.truncated ? " · 已截断" : ""}
                          </span>
                        </span>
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
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: space.sm,
                }}
              >
                <span
                  style={{
                    fontSize: fontSize.sm,
                    fontWeight: 600,
                    color: neutral[700],
                  }}
                >
                  执行步骤
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
                  {planSteps.length} 项
                </span>
              </div>
              {planStepsPending ? (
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
              ) : planStepsQuery?.isError ? (
                <div
                  data-testid="plan-steps-error"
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
                  {isApiError(planStepsQuery.error)
                    ? planStepsQuery.error.message
                    : "执行步骤加载失败"}
                </div>
              ) : planStepsDegraded && planSteps.length === 0 ? (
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
                  暂不可用（主 Agent 会话未建立或 worker 离线）
                </div>
              ) : planSteps.length === 0 ? (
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
                  暂无执行步骤（agent 拆解后自动出现）
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.xs,
                  }}
                >
                  {planSteps.map((s: PlanStepItem, i: number) => {
                    const st =
                      PLAN_STEP_THEME[s.status] ?? PLAN_STEP_THEME.pending;
                    return (
                      <div
                        key={s.id ?? `${i}-${s.content}`}
                        data-testid={`plan-step-${s.status}`}
                        title={s.priority ? `优先级 ${s.priority}` : undefined}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: space.sm,
                          fontSize: fontSize.sm,
                          color: neutral[700],
                          padding: `${space.xs}px ${space.sm}px`,
                          border: `1px solid ${neutral[200]}`,
                          borderRadius: radius.md,
                          backgroundColor: "var(--color-surface)",
                        }}
                      >
                        <span
                          aria-hidden
                          style={{
                            color: st.color,
                            fontSize: fontSize.sm,
                            flexShrink: 0,
                            width: 16,
                            textAlign: "center",
                          }}
                        >
                          {st.icon}
                        </span>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            textDecoration:
                              s.status === "cancelled"
                                ? "line-through"
                                : "none",
                            color:
                              s.status === "cancelled"
                                ? neutral[400]
                                : neutral[700],
                          }}
                        >
                          {s.content}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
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
                <span
                  style={{
                    fontSize: fontSize.sm,
                    fontWeight: 600,
                    color: neutral[700],
                  }}
                >
                  产出物
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
                  {artifactsQuery.data?.total ?? 0} 个
                </span>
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
                    gap: space.xs,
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
                            {ARTIFACT_TYPE_LABEL[a.type] ?? a.type} · v
                            {a.currentVersion}
                            {a.acceptedFlag ? " · 已验收" : ""}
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
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: space.sm,
                }}
              >
                <span
                  style={{
                    fontSize: fontSize.sm,
                    fontWeight: 600,
                    color: neutral[700],
                  }}
                >
                  待办 Issue
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
                  {issuesQuery.data?.total ?? 0} 个
                </span>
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
                    gap: space.xs,
                  }}
                >
                  {(issuesQuery.data?.items ?? []).map((it: TaskIssueItem) => {
                    const badge =
                      ISSUE_STATUS_BADGE[it.status] ?? ISSUE_STATUS_BADGE.open;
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
                          <span style={{ fontSize: 10, color: badge.color }}>
                            {badge.label}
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
      {/* 计划文档弹窗：正文随列表已下发，纯展示不取数 */}
      <PlanDocModal doc={planDoc} onClose={() => setPlanDoc(null)} />
      <ArtifactDocModal
        artifact={planArtifact}
        onOpenInDocs={onOpenArtifactDoc}
        onClose={() => setPlanArtifact(null)}
      />
    </div>
  );
}

/** 执行步骤状态主题（对齐 serve todo status：pending/in_progress/completed/cancelled）。 */
const PLAN_STEP_THEME: Record<string, { icon: string; color: string }> = {
  completed: { icon: "✓", color: "#10B981" },
  // plan_tasks.status 词表（schema 契约）：done=完成、blocked=阻塞、skipped=跳过。
  // 不识别会被兜底成 pending（画 ○ 未完成），导致「已完成步骤仍显示未完成」。
  done: { icon: "✓", color: "#10B981" },
  blocked: { icon: "⊘", color: "var(--color-danger-text)" },
  skipped: { icon: "−", color: neutral[300] },
  in_progress: { icon: "◐", color: "#0D9488" },
  cancelled: { icon: "✕", color: neutral[300] },
  pending: { icon: "○", color: neutral[400] },
};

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
  planArtifactsQuery,
  issuesQuery,
  agents,
  onEditTaskInfo,
  onOpenArtifacts,
  onOpenIssues,
  onToggleManagedMode,
  onOpenIssueDetail,
  onOpenArtifactDoc,
  onUploadPlanDoc,
  planDocsQuery,
  planStepsQuery,
  selectedTaskId,
  onSelectTask,
  onOpenTaskDetail,
}: {
  team: any;
  task: any;
  taskId: string;
  artifactsQuery: any;
  planArtifactsQuery?: any;
  issuesQuery: any;
  agents: any[];
  onEditTaskInfo: () => void;
  onOpenArtifacts: () => void;
  onOpenIssues: () => void;
  onToggleManagedMode: (v: boolean) => void;
  onOpenIssueDetail?: (issueId: string) => void;
  onOpenArtifactDoc?: (artifact: ArtifactItem) => void;
  /** 上传计划文件入口（计划 Tab）；缺省不显示。 */
  onUploadPlanDoc?: () => void;
  /** 计划文档/执行步骤查询（计划 Tab 用；会话页提供并轮询）。 */
  planDocsQuery?: any;
  planStepsQuery?: any;
  /** 聚焦任务 id + 切换/打开详情回调（状态 Tab 列表与子 Tab 下拉共用）。 */
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenTaskDetail?: (taskId: string) => void;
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
      <div
        style={{
          display: "flex",
          borderBottom: `1px solid ${neutral[200]}`,
          backgroundColor: neutral[50],
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="main-tab-team"
          data-active={activeMainTab === "team"}
          onClick={() => {
            userPickedTabRef.current = true;
            setActiveMainTab("team");
          }}
          style={{
            flex: 1,
            minWidth: 0,
            padding: `${space.sm}px ${space.md}px`,
            border: "none",
            borderBottom: `2px solid ${activeMainTab === "team" ? "#0D9488" : "transparent"}`,
            backgroundColor:
              activeMainTab === "team" ? "var(--color-surface)" : "transparent",
            color: activeMainTab === "team" ? "#0D9488" : neutral[500],
            fontSize: fontSize.sm,
            fontWeight: activeMainTab === "team" ? 600 : 400,
            cursor: "pointer",
            fontFamily: fontFamily.body,
            whiteSpace: "nowrap",
          }}
        >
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
            style={{
              flex: 1,
              minWidth: 0,
              padding: `${space.sm}px ${space.md}px`,
              border: "none",
              borderBottom: `2px solid ${activeMainTab === "task" ? "#0D9488" : "transparent"}`,
              backgroundColor:
                activeMainTab === "task"
                  ? "var(--color-surface)"
                  : "transparent",
              color: activeMainTab === "task" ? "#0D9488" : neutral[500],
              fontSize: fontSize.sm,
              fontWeight: activeMainTab === "task" ? 600 : 400,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              whiteSpace: "nowrap",
            }}
          >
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
          />
        )}
        {activeMainTab === "task" && hasTask && (
          <TaskSubTabs
            team={team}
            task={task}
            taskId={taskId}
            artifactsQuery={artifactsQuery}
            planArtifactsQuery={planArtifactsQuery}
            issuesQuery={issuesQuery}
            agents={agents}
            onEditTaskInfo={onEditTaskInfo}
            onOpenArtifacts={onOpenArtifacts}
            onOpenIssues={onOpenIssues}
            onOpenIssueDetail={onOpenIssueDetail}
            onOpenArtifactDoc={onOpenArtifactDoc}
            onUploadPlanDoc={onUploadPlanDoc}
            planDocsQuery={planDocsQuery}
            planStepsQuery={planStepsQuery}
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
  const save = useMutation({
    mutationFn: (payload: {
      defaultModelId?: string | null;
      preferredWorkerId?: string | null;
    }) => teamsApi.update(team.id, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["team", team.id] });
      qc.invalidateQueries({ queryKey: ["teams"] });
    },
  });
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "12px 14px",
        borderRadius: 10,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: "var(--color-surface)",
      }}
    >
      <div
        style={{ fontSize: fontSize.sm, fontWeight: 700, color: neutral[800] }}
      >
        运行配置
      </div>
      <div style={{ fontSize: 10, color: neutral[400] }}>
        群聊默认；成员单独配置的模型/Worker 优先。
      </div>
      <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <span style={{ fontSize: 10, color: neutral[400] }}>默认模型</span>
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
      <label style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        <span style={{ fontSize: 10, color: neutral[400] }}>首选 Worker</span>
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
      {save.isError && (
        <span style={{ fontSize: 10, color: "var(--color-danger-text)" }}>
          {isApiError(save.error) ? save.error.message : "保存失败"}
        </span>
      )}
      <span style={{ fontSize: 9, color: neutral[400] }}>
        {save.isPending ? "保存中…" : "修改自动保存"}
      </span>
    </div>
  );
}
