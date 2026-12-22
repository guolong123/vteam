"use client";

/**
 * TaskDetailDrawer（任务抽屉详情，Todo 2 完整数据接入）
 * =============================================
 * 看板 TaskCard 去聊天化：点击卡片打开本抽屉，不再 router.push(/tasks/:id) 聊天页。
 * 数据源：GET /tasks/:id + GET /tasks/:id/artifacts + GET /issues?taskId= +
 * GET /teams/:teamId；无任何聊天组件（MessageList/输入/SSE）。
 * 铁律 T15：无 fixed / 100vh / 100vw，浮层 absolute 相对宿主 + 遮罩 + Esc 关闭。
 */
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { readableErrorMessage } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { TaskStatusActions } from "@/src/components/tasks/task-status-actions";
import { teamsApi } from "@/src/api/teams";
import { AgentAvatar } from "@/src/components/ui";
import {
  type RoleKey,
  ROLE_KEYS,
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

import type { TaskApiStatus } from "@/src/types/task-status";
import { STATUS_LABEL } from "@/src/types/task-status";

interface TaskDetail {
  id: string;
  title: string;
  description: string | null;
  status: TaskApiStatus;
  mainAgentMemberId: string | null;
  teamAgentIds: string[];
  teamId?: string | null;
  createdAt: string;
}

interface ArtifactItem {
  id: string;
  taskId: string;
  type: string;
  title: string;
  currentVersion: number;
  acceptedFlag: boolean;
  createdAt: string;
}

interface ArtifactsResponse {
  items: ArtifactItem[];
  total: number;
}

interface IssueItem {
  id: string;
  taskId: string;
  title: string;
  status: "open" | "in_progress" | "resolved" | "closed" | "rejected";
}

interface IssuesResponse {
  items: IssueItem[];
  total: number;
}

/** 状态中文标签（唯一定义见 `@/src/types/task-status`，此处直接引用导入的 `STATUS_LABEL`）。 */

const ISSUE_LABEL: Record<IssueItem["status"], string> = {
  open: "待处理",
  in_progress: "进行中",
  resolved: "已解决",
  closed: "已关闭",
  rejected: "已驳回",
};

function toRoles(agentIds: string[]): RoleKey[] {
  const roles: RoleKey[] = [];
  for (const id of agentIds ?? []) {
    const rest = id.startsWith("a_") ? id.slice(2) : id;
    if ((ROLE_KEYS as readonly string[]).includes(rest)) {
      roles.push(rest as RoleKey);
    }
  }
  return roles;
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[600] }}>
      {children}
    </div>
  );
}

/** 抽屉内分区查询失败：给文案 + 重试（此前仅 console.error，界面会被误读为「暂无」）。 */
function SectionError({
  testid,
  message,
  onRetry,
}: {
  testid: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid={testid}
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.sm,
        fontSize: fontSize.sm,
        color: "var(--color-danger-text)",
      }}
    >
      <span style={{ flex: 1, minWidth: 0 }}>{message}</span>
      <button
        type="button"
        onClick={onRetry}
        style={{
          padding: "2px 10px",
          borderRadius: radius.md,
          border: `1px solid ${neutral[200]}`,
          backgroundColor: "var(--color-surface)",
          color: neutral[600],
          fontSize: fontSize.xs,
          cursor: "pointer",
          fontFamily: fontFamily.body,
          flexShrink: 0,
        }}
      >
        重试
      </button>
    </div>
  );
}

interface TaskDetailDrawerProps {
  taskId: string | null;
  onClose: () => void;
}

export function TaskDetailDrawer({ taskId, onClose }: TaskDetailDrawerProps) {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const enabled = !!taskId && !!user?.id;

  useEffect(() => {
    if (!taskId) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [taskId, onClose]);

  const taskQuery = useQuery({
    queryKey: ["task", taskId],
    queryFn: () => api.get<TaskDetail>(`/tasks/${taskId}`),
    enabled,
    retry: false,
  });
  const artifactsQuery = useQuery({
    queryKey: ["task", taskId, "artifacts"],
    queryFn: () =>
      api.get<ArtifactsResponse>(`/tasks/${taskId}/artifacts`, { query: { pageSize: 10 } }),
    enabled,
    retry: false,
  });
  const issuesQuery = useQuery({
    queryKey: ["task-issues", taskId],
    queryFn: () =>
      api.get<IssuesResponse>("/issues", { query: { taskId: taskId!, page: 1, pageSize: 100 } }),
    enabled,
    retry: false,
  });

  const teamId = taskQuery.data?.teamId ?? null;
  const teamQuery = useQuery({
    queryKey: ["team", teamId],
    queryFn: () => teamsApi.get(teamId!),
    enabled: !!teamId && !!user?.id,
    retry: false,
  });

  useEffect(() => {
    if (taskQuery.error) console.error("[TaskDetailDrawer] GET /tasks/:id failed", { taskId, error: taskQuery.error });
  }, [taskQuery.error, taskId]);
  useEffect(() => {
    if (artifactsQuery.error) console.error("[TaskDetailDrawer] GET /tasks/:id/artifacts failed", { taskId, error: artifactsQuery.error });
  }, [artifactsQuery.error, taskId]);
  useEffect(() => {
    if (issuesQuery.error) console.error("[TaskDetailDrawer] GET /issues?taskId= failed", { taskId, error: issuesQuery.error });
  }, [issuesQuery.error, taskId]);
  useEffect(() => {
    if (teamQuery.error) console.error("[TaskDetailDrawer] GET /teams/:id failed", { taskId, teamId, error: teamQuery.error });
  }, [teamQuery.error, taskId, teamId]);

  if (!taskId) return null;

  const task = taskQuery.data;
  const artifacts = artifactsQuery.data?.items ?? [];
  const issues = [...(issuesQuery.data?.items ?? [])];
  const team = teamQuery.data ?? null;

  return (
    <div
      data-testid="task-detail-drawer"
      data-task-id={taskId}
      onClick={(e) => e.stopPropagation()}
      style={{ position: "absolute", inset: 0, zIndex: 50, ...baseFont }}
    >
      <div
        aria-hidden
        data-testid="task-drawer-backdrop"
        onClick={onClose}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <aside
        role="dialog"
        aria-label="任务详情"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          width: 440,
          maxWidth: "calc(100% - 32px)",
          display: "flex",
          flexDirection: "column",
          gap: space.lg,
          padding: `${space.xl}px`,
          overflow: "auto",
          backgroundColor: "var(--color-surface)",
          borderLeft: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: space.sm }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: fontSize.xs, color: neutral[500], fontFamily: fontFamily.mono }}>{taskId}</div>
            <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900], marginTop: space.xs }}>
              {taskQuery.isPending ? "加载中…" : (task?.title ?? "任务不存在")}
            </div>
          </div>
          <button
            type="button"
            data-testid="task-drawer-close"
            onClick={onClose}
            aria-label="关闭"
            style={{
              padding: `${space.xs}px ${space.sm}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            ✕
          </button>
        </div>

        {taskQuery.isError ? (
          <div role="alert" style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)" }}>
            {readableErrorMessage(taskQuery.error, "加载任务详情失败")}
          </div>
        ) : null}

        {task ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <span
                data-testid="status-badge"
                data-status={STATUS_LABEL[task.status]}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  padding: `${space.xs}px ${space.sm + 2}px`,
                  borderRadius: radius.pill,
                  backgroundColor: "var(--color-neutral-50)",
                  border: "1px solid var(--color-neutral-300)",
                  color: "var(--color-neutral-600)",
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  lineHeight: 1.4,
                  whiteSpace: "nowrap",
                  ...baseFont,
                }}
              >
                {STATUS_LABEL[task.status]}
              </span>
            </div>

            {task.description ? (
              <div data-testid="task-drawer-description" style={{ fontSize: fontSize.md, color: neutral[700], lineHeight: 1.6 }}>
                {task.description}
              </div>
            ) : null}

            <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>主 Agent：</span>
              <span data-testid="task-drawer-main-agent" style={{ fontSize: fontSize.sm, color: neutral[800] }}>
                {task.mainAgentMemberId ?? "未指定"}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>团队：</span>
              <span data-testid="task-drawer-team" style={{ fontSize: fontSize.sm, color: neutral[800] }}>
                {team ? team.name : (task.teamId ?? "未指派")}
              </span>
              <span style={{ display: "inline-flex" }}>
                {toRoles(task.teamAgentIds).map((role) => (
                  <span key={role} style={{ marginLeft: -6 }}>
                    <AgentAvatar role={role} size="sm" />
                  </span>
                ))}
              </span>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
              <SectionTitle>产出物（{artifactsQuery.data?.total ?? artifacts.length}）</SectionTitle>
              {artifactsQuery.isPending ? (
                <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>加载中…</div>
              ) : artifactsQuery.isError ? (
                <SectionError
                  testid="task-drawer-artifacts-error"
                  message={readableErrorMessage(artifactsQuery.error, "加载产出物失败")}
                  onRetry={() => void artifactsQuery.refetch()}
                />
              ) : artifacts.length === 0 ? (
                <div data-testid="task-drawer-artifacts-empty" style={{ fontSize: fontSize.sm, color: neutral[500] }}>暂无产出物</div>
              ) : (
                <ul data-testid="task-drawer-artifacts" style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: space.xs }}>
                  {artifacts.map((a) => (
                    <li key={a.id} style={{ fontSize: fontSize.sm, color: neutral[800], display: "flex", justifyContent: "space-between", gap: space.sm }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.title}</span>
                      <span style={{ color: neutral[500], flexShrink: 0 }}>v{a.currentVersion}{a.acceptedFlag ? " · 已验收" : ""}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
              <SectionTitle>Issue（{issuesQuery.data?.total ?? issues.length}）</SectionTitle>
              {issuesQuery.isPending ? (
                <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>加载中…</div>
              ) : issuesQuery.isError ? (
                <SectionError
                  testid="task-drawer-issues-error"
                  message={readableErrorMessage(issuesQuery.error, "加载 Issue 失败")}
                  onRetry={() => void issuesQuery.refetch()}
                />
              ) : issues.length === 0 ? (
                <div data-testid="task-drawer-issues-empty" style={{ fontSize: fontSize.sm, color: neutral[500] }}>暂无 Issue</div>
              ) : (
                <ul data-testid="task-drawer-issues" style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: space.xs }}>
                  {issues.slice(0, 10).map((i) => (
                    <li key={i.id} style={{ fontSize: fontSize.sm, color: neutral[800], display: "flex", justifyContent: "space-between", gap: space.sm }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{i.title}</span>
                      <span style={{ color: neutral[500], flexShrink: 0 }}>{ISSUE_LABEL[i.status]}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <TaskStatusActions taskId={task.id} status={task.status} />

            {task.teamId ? (
              <button
                type="button"
                data-testid="enter-team-session-drawer"
                data-team-id={task.teamId}
                onClick={() => router.push(`/teams/${task.teamId}/session`)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space.xs,
                  width: "100%",
                  padding: `${space.sm}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.md,
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                进入团队会话 →
              </button>
            ) : (
              <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>该任务尚未指派团队</div>
            )}
          </>
        ) : null}
      </aside>
    </div>
  );
}
