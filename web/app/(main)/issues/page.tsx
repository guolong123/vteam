"use client";

/**
 * Issue 管理页（issue-management plan todo 4）
 * =============================================================
 * 任务内 issue 协作管理：列表（任务/状态筛选 + 状态/标签徽章 + 指派 +
 * 任务标题 + 创建者 + 时间）+ 创建/编辑弹窗 + 状态流转按钮组 + 删除确认。
 *
 * - 团队上下文：仿 board 页 `?teamId=` 必填——进入无 teamId → 重定向
 *   /teams；任务下拉数据源 GET /tasks?teamId=。
 * - 数据源：
 *   · useQuery(["issues", taskId, status]) → GET /issues?taskId=&status=（选中任务后）
 *   · GET /tasks?teamId= → 任务筛选下拉
 *   · GET /tasks/:id → 团队实例（T5 指派下拉按实例：开发者-1/开发者-2 分开，提交 assigneeInstanceId）
 *   · 省略 GET /users 指派用户下拉——users 端点挂 AdminGuard（成员 403），
 *     assigneeUserId 仅经后端 DTO 透传支持，UI 仅保留成员实例指派。
 * - 工具条：任务筛选下拉 + 状态筛选下拉 + 新建按钮（已选任务即显示，
 *   成员可建——issue 是任务内协作，后端经 task.teamId 校验任务成员）。
 * - 状态流转：独立 IssueStatusActions（禁止复用 Task 的 start/reject 常量，
 *   Metis m6——两者 action 同名），POST /issues/:id/transition。
 * - 删除：ConfirmDialog → DELETE /issues/:id（软删）。
 * - 风格对齐 models/skills 管理页（白卡 + 徽章 + 弹窗 + token 引用，
 *   铁律 T15：无 fixed / 100vh / 100vw，弹窗 absolute 相对宿主）。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { ConfirmDialog, EmptyState, QueryErrorState } from "@/src/components/ui";
import { teamsApi } from "@/src/api/teams";
import { IssueStatusActions } from "@/src/components/tasks/issue-status-actions";
import { IssueDetailModal } from "@/src/components/tasks/issue-detail-modal";
import { neutral, space, radius, fontSize, fontFamily, shadow, roles, layout, type RoleKey } from "@/src/theme/tokens";
import type {
  CreateIssuePayload,
  IssueItem,
  IssuePriority,
  IssueStatus,
  IssuesResponse,
  UpdateIssuePayload,
} from "@/src/types/issues";
import { ISSUE_PRIORITY_BADGE } from "@/src/components/tasks/task-detail-types";
import { formatDateTime } from "@/lib/datetime-format";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ------------------------------ 页面内扩展 token（仿原型范式，不写 tokens.ts） ------------------------------ */

/** Issue 状态五色：open=灰蓝 / in_progress=蓝 / resolved=绿 / closed=灰 / rejected=红（独立于任务态语义）。 */
const ISSUE_STATUS_THEME: Record<IssueStatus, { label: string; color: string; bg: string; border: string }> = {
  open: { label: "待处理", color: "var(--color-neutral-600)", bg: "var(--color-neutral-50)", border: "var(--color-neutral-300)" },
  in_progress: { label: "进行中", color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 22%, transparent)" },
  resolved: { label: "已解决", color: "#059669", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
  closed: { label: "已关闭", color: "var(--color-neutral-500)", bg: "var(--color-neutral-100)", border: "var(--color-neutral-200)" },
  rejected: { label: "已拒绝", color: "#DC2626", bg: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.22)" },
};

/** tags 标签徽章多彩循环色板（需求/缺陷/优化 等自由标签按 index 循环取色）。 */
const TAG_THEMES: { color: string; bg: string; border: string }[] = [
  { color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 22%, transparent)" },
  { color: "#7C3AED", bg: "rgba(124,58,237,0.10)", border: "rgba(124,58,237,0.22)" },
  { color: "#059669", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
  { color: "#D97706", bg: "rgba(245,158,11,0.10)", border: "rgba(245,158,11,0.28)" },
  { color: "#DC2626", bg: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.22)" },
  { color: "var(--color-primary)", bg: "#F0FDFA", border: "#99F6E4" },
];

/* ------------------------------ 子组件 ------------------------------ */

/** issue 状态徽章（对齐 models 凭据徽章视觉）。 */
function IssueStatusBadge({ status }: { status: IssueStatus }) {
  const theme = ISSUE_STATUS_THEME[status] ?? ISSUE_STATUS_THEME.open;
  return (
    <span
      data-testid="issue-status-badge"
      data-status={status}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: space.xs,
        padding: `${space.xs}px ${space.sm + 2}px`,
        borderRadius: radius.pill,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        fontSize: fontSize.sm,
        fontWeight: 500,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        flexShrink: 0,
        ...baseFont,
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
      {theme.label}
    </span>
  );
}

/** tags 标签徽章（多彩，按 index 循环取色）。 */
function TagBadge({ tag, idx }: { tag: string; idx: number }) {
  const theme = TAG_THEMES[idx % TAG_THEMES.length];
  return (
    <span
      data-testid="issue-tag-badge"
      data-tag={tag}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: `${space.xs - 1}px ${space.sm + 1}px`,
        borderRadius: radius.sm,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        fontSize: fontSize.sm,
        fontWeight: 500,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        ...baseFont,
      }}
    >
      {tag}
    </span>
  );
}

/* ------------------------------ 创建 / 编辑弹窗 ------------------------------ */

interface IssueFormModalProps {
  open: boolean;
  /** 非空 = 编辑（预填）；null = 创建 */
  editing: IssueItem | null;
  taskId: string;
  /** 指派候选：任务团队实例（T5：{id:实例 id, name:别名, role}，开发者-1/开发者-2 分开）。 */
  agents: { id: string; name: string; role: string | null }[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: CreateIssuePayload | UpdateIssuePayload) => void;
}

function IssueFormModal({ open, editing, taskId, agents, submitting, error, onClose, onSubmit }: IssueFormModalProps) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<IssuePriority>("medium");
  const [tags, setTags] = useState("");
  const [assigneeInstanceId, setAssigneeInstanceId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Esc 关闭（对齐 user-form-overlay 模式）
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  // 每次打开重置表单：编辑预填（T5：优先实例 id，兼容旧 agentId 数据），创建清空
  useEffect(() => {
    if (!open) return;
    setTitle(editing?.title ?? "");
    setDescription(editing?.description ?? "");
    setPriority(editing?.priority ?? "medium");
    setTags((editing?.tags ?? []).join(", "));
    setAssigneeInstanceId(editing?.assigneeInstanceId ?? editing?.assigneeAgentId ?? "");
    setFormError(null);
  }, [open, editing]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!title.trim()) {
      setFormError("请填写 issue 标题");
      return;
    }
    const tagList = tags
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
    setFormError(null);
    if (editing) {
      onSubmit({
        title: title.trim(),
        description: description.trim() ? description.trim() : null,
        priority,
        tags: tagList,
        assigneeInstanceId: assigneeInstanceId || null,
      });
    } else {
      onSubmit({
        taskId,
        title: title.trim(),
        description: description.trim() ? description.trim() : undefined,
        priority,
        tags: tagList,
        assigneeInstanceId: assigneeInstanceId || undefined,
      });
    }
  };

  return (
    <div
      data-testid="issue-form-overlay"
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 60,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "8%",
        ...baseFont,
      }}
    >
      {/* 轻遮罩：点击关闭 */}
      <div
        aria-hidden
        data-testid="issue-form-mask"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />

      <form
        data-testid="issue-form"
        onSubmit={handleSubmit}
        noValidate
        style={{
          position: "relative",
          width: 520,
          maxWidth: "calc(100% - 48px)",
          display: "flex",
          flexDirection: "column",
          gap: space.md,
          padding: `${space.xl}px`,
          borderRadius: radius.lg,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
        }}
      >
        <div>
          <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900], lineHeight: 1.3 }}>
            {editing ? "编辑 Issue" : "新建 Issue"}
          </div>
          <div style={{ fontSize: fontSize.sm, color: neutral[500], marginTop: space.xs }}>
            {editing ? "修改标题 / 描述 / 标签 / 指派（变更指派会重新校验任务团队）" : "在任务内创建 issue，指派任务团队成员处理"}
          </div>
        </div>

        <label style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[700] }}>
            标题 <span style={{ color: "#DC2626" }}>*</span>
          </span>
          <input
            data-testid="issue-title-input"
            value={title}
            maxLength={128}
            placeholder="如：登录页适配深色模式"
            onChange={(e) => setTitle(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],

              fontFamily: fontFamily.body,
            }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[700] }}>描述</span>
          <textarea
            data-testid="issue-description-input"
            value={description}
            rows={3}
            maxLength={2048}
            placeholder="补充 issue 背景 / 复现步骤 / 验收标准（可选）"
            onChange={(e) => setDescription(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],

              resize: "vertical",
              fontFamily: fontFamily.body,
            }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[700] }}>
            标签 <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>（逗号分隔，如 需求,缺陷）</span>
          </span>
          <input
            data-testid="issue-tags-input"
            value={tags}
            placeholder="需求, 缺陷, 优化…"
            onChange={(e) => setTags(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],

              fontFamily: fontFamily.body,
            }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[700] }}>优先级</span>
          <select
            data-testid="issue-priority-select"
            value={priority}
            onChange={(e) => setPriority(e.target.value as IssuePriority)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],
              fontFamily: fontFamily.body,
              cursor: "pointer",
            }}
          >
            <option value="high">高优先</option>
            <option value="medium">中优先</option>
            <option value="low">低优先</option>
          </select>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[700] }}>指派成员</span>
          <select
            data-testid="issue-assignee-select"
            value={assigneeInstanceId}
            onChange={(e) => setAssigneeInstanceId(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              fontSize: fontSize.md,
              color: neutral[800],

              fontFamily: fontFamily.body,
            }}
          >
            <option value="">不指派</option>
            {/* T5：按实例列出（别名唯一标识，@开发者-1 与 @开发者-2 分开），value=实例 id */}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.role ? `（${roles[a.role as RoleKey]?.label ?? a.role}）` : ""}
              </option>
            ))}
          </select>
        </label>

        {(formError || error) && (
          <div role="alert" style={{ fontSize: fontSize.sm, color: "#DC2626", fontWeight: 500 }}>
            {formError ?? error}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: space.sm, marginTop: space.sm }}>
          <button
            type="button"
            data-testid="issue-form-cancel"
            onClick={onClose}
            disabled={submitting}
            style={{
              padding: `${space.sm + 1}px ${space.lg}px`,
              borderRadius: radius.pill,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.md,
              cursor: submitting ? "default" : "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            取消
          </button>
          <button
            type="submit"
            data-testid="issue-form-submit"
            disabled={submitting}
            style={{
              padding: `${space.sm + 1}px ${space.lg}px`,
              borderRadius: radius.pill,
              border: "none",
              backgroundColor: "var(--color-primary)",
              color: "#FFFFFF",
              fontSize: fontSize.md,
              fontWeight: 500,
              cursor: submitting ? "default" : "pointer",
              opacity: submitting ? 0.6 : 1,
              boxShadow: "0 6px 16px color-mix(in srgb, var(--color-primary) 30%, transparent)",
              fontFamily: fontFamily.body,
            }}
          >
            {submitting ? "保存中…" : editing ? "保存" : "创建"}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ------------------------------ 列表行 ------------------------------ */

interface IssueRowProps {
  issue: IssueItem;
  agents: { id: string; name: string; role: string | null }[];
  onEdit: (issue: IssueItem) => void;
  onDelete: (issue: IssueItem) => void;
  /** 主列点击 → 弹 Issue 详情（is_0000000012）。 */
  onOpenDetail?: (issue: IssueItem) => void;
}

function IssueRow({ issue, agents, onEdit, onDelete, onOpenDetail }: IssueRowProps) {
  // T5：指派实例展示别名（agents=任务实例列表）；存量/未命中回退 agent/user 名
  const assigneeInst = issue.assigneeInstanceId
    ? agents.find((a) => a.id === issue.assigneeInstanceId)
    : undefined;
  const assignee = assigneeInst
    ? `${assigneeInst.name}${assigneeInst.role ? `（${roles[assigneeInst.role as RoleKey]?.label ?? assigneeInst.role}）` : ""}`
    : (issue.assigneeAgentName ?? issue.assigneeUserName);
  const creator = issue.creatorUserName ?? issue.creatorAgentName ?? issue.creatorUserId;
  return (
    <div
      data-testid="issue-item"
      data-issue-id={issue.id}
      data-status={issue.status}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: space.lg,
        padding: `${space.lg}px ${space.xl}px`,
        borderRadius: radius.lg,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        boxShadow: shadow.sm,
        transition: "border-color .15s ease, background-color .15s ease",
        ...baseFont,
      }}
      onMouseEnter={(e) => {
        (e.currentTarget as HTMLDivElement).style.backgroundColor = "var(--color-neutral-50)";
      }}
      onMouseLeave={(e) => {
        (e.currentTarget as HTMLDivElement).style.backgroundColor = "var(--color-surface)";
      }}
    >
      {/* 主列：标题 + 状态徽章 + 标签徽章 + 元信息（点击弹详情，is_0000000012） */}
      <div
        role="button"
        tabIndex={0}
        aria-label={`查看 issue 详情：${issue.title}`}
        data-testid="issue-row-detail"
        title="点击查看详情"
        onClick={() => onOpenDetail?.(issue)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenDetail?.(issue);
          }
        }}
        style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: space.sm, cursor: "pointer" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
          <span
            data-testid="issue-title"
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {issue.title}
          </span>
          {issue.tags.length > 0 && (
            <span data-testid="issue-tags" style={{ display: "inline-flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
              {issue.tags.map((tag, idx) => (
                <TagBadge key={`${tag}-${idx}`} tag={tag} idx={idx} />
              ))}
            </span>
          )}
          <span
            data-testid="issue-priority-badge"
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: "2px 8px",
              borderRadius: radius.pill,
              backgroundColor: ISSUE_PRIORITY_BADGE[issue.priority ?? "medium"].bg,
              border: `1px solid ${ISSUE_PRIORITY_BADGE[issue.priority ?? "medium"].border}`,
              color: ISSUE_PRIORITY_BADGE[issue.priority ?? "medium"].color,
              fontSize: fontSize.xs,
              fontWeight: 500,
              whiteSpace: "nowrap",
            }}
          >
            {ISSUE_PRIORITY_BADGE[issue.priority ?? "medium"].label}
          </span>
          <IssueStatusBadge status={issue.status} />
        </div>

        {issue.description && (
          <div
            data-testid="issue-description"
            style={{
              fontSize: fontSize.md,
              color: neutral[600],
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {issue.description}
          </div>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.md,
            flexWrap: "wrap",
            fontSize: fontSize.sm,
            color: neutral[500],
          }}
        >
          <span data-testid="issue-task" style={{ display: "inline-flex", alignItems: "center", gap: space.xs }}>
            <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>▤</span>
            {issue.taskTitle ?? "未关联任务"}
          </span>
          <span aria-hidden style={{ color: neutral[300] }}>·</span>
          <span data-testid="issue-assignee">
            指派：{assignee ?? "—"}
          </span>
          <span aria-hidden style={{ color: neutral[300] }}>·</span>
          <span data-testid="issue-creator">
            创建者：{creator ?? "—"}
          </span>
          <span aria-hidden style={{ color: neutral[300] }}>·</span>
          <span data-testid="issue-created-at">{formatDateTime(issue.createdAt)}</span>
        </div>
      </div>

      {/* 操作列：编辑 / 删除 + 状态流转按钮组（横向一行，窄屏换行） */}
      <div
        style={{
          flexShrink: 0,
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: space.sm,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
          <button
            type="button"
            data-testid="issue-edit-button"
            onClick={() => onEdit(issue)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: space.xs,
              padding: `${space.xs + 1}px ${space.md}px`,
              borderRadius: radius.pill,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.sm,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              transition: "border-color .15s ease, color .15s ease",
            }}
          >
            ✎ 编辑
          </button>
          <button
            type="button"
            data-testid="issue-delete-button"
            onClick={() => onDelete(issue)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: space.xs,
              padding: `${space.xs + 1}px ${space.md}px`,
              borderRadius: radius.pill,
              border: `1px solid rgba(239,68,68,0.22)`,
              backgroundColor: "var(--color-surface)",
              color: "#DC2626",
              fontSize: fontSize.sm,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              transition: "border-color .15s ease, color .15s ease",
            }}
          >
            ✕ 删除
          </button>
        </div>
        <IssueStatusActions issueId={issue.id} status={issue.status} />
      </div>
    </div>
  );
}

/* ================================ 页面主组件 ================================ */

interface TaskOption {
  id: string;
  title: string;
}

interface TasksResponse {
  items: { id: string; title: string }[];
  total: number;
  page: number;
  pageSize: number;
}

/** GET /tasks/:id → instances 条目（T5 指派候选：实例 id + 别名 + 角色）。 */
interface TaskAssigneeOption {
  id: string;
  agentId: string;
  alias: string | null;
  seq: number;
  name: string;
  role: string | null;
  main: boolean;
}

type StatusFilterKey = "all" | IssueStatus;

const STATUS_FILTERS: { key: StatusFilterKey; label: string }[] = [
  { key: "all", label: "全部状态" },
  { key: "open", label: "待处理" },
  { key: "in_progress", label: "进行中" },
  { key: "resolved", label: "已解决" },
  { key: "closed", label: "已关闭" },
  { key: "rejected", label: "已拒绝" },
];

export default function IssuesPage() {
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();

  // 团队上下文：URL ?teamId= 优先；无 teamId 时展示团队选择器并默认选中首个可见团队
  // （Dock 已提供「Issue 管理」一级入口，不能把用户重定向走）。
  const [teamId, setTeamId] = useState<string | null>(null);
  const [taskId, setTaskId] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<StatusFilterKey>("all");

  useEffect(() => {
    const urlTeamId = new URLSearchParams(window.location.search).get("teamId");
    if (urlTeamId) setTeamId(urlTeamId);
  }, []);

  const teamsQuery = useQuery({
    queryKey: ["teams", "issues-page"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: !!user?.id,
  });
  const teams = useMemo(() => teamsQuery.data?.items ?? [], [teamsQuery.data]);

  // 无 URL 指定时默认选中第一个可见团队，避免空页；用户仍可在工具条切换团队。
  useEffect(() => {
    if (!teamId && teams.length > 0) setTeamId(teams[0].id);
  }, [teamId, teams]);

  // 弹窗状态：创建（null 关闭）+ 编辑（issue 非空）
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<IssueItem | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<IssueItem | null>(null);
  // Issue 详情弹窗（is_0000000012：IssueRow 主列点击）
  const [detailIssueId, setDetailIssueId] = useState<string | null>(null);

  // 任务下拉：GET /tasks?teamId=
  const tasksQuery = useQuery({
    queryKey: ["team-tasks", teamId],
    queryFn: () =>
      api.get<TasksResponse>("/tasks", { query: { teamId: teamId!, page: 1, pageSize: 100 } }),
    enabled: !!teamId,
  });
  const tasks: TaskOption[] = (tasksQuery.data?.items ?? []).map((t) => ({ id: t.id, title: t.title }));

  // teamId 变化 → 重置任务选中（避免残留上团队任务）
  useEffect(() => {
    setTaskId("");
    setStatusFilter("all");
  }, [teamId]);

  // issue 列表：默认「全部任务」→ 按团队过滤（GET /issues?teamId=）；选中具体任务 → 按任务过滤
  const issuesQuery = useQuery({
    queryKey: ["issues", taskId, statusFilter, teamId],
    queryFn: () =>
      api.get<IssuesResponse>("/issues", {
        query: {
          ...(taskId ? { taskId } : { teamId: teamId ?? undefined }),
          status: statusFilter === "all" ? undefined : statusFilter,
          page: 1,
          pageSize: 100,
        },
      }),
    enabled: !!teamId,
  });
  const issues = issuesQuery.data?.items ?? [];

  // 指派成员下拉（T5 实例化）：数据源 = 任务团队实例（GET /tasks/:id → instances，
  // 同角色多实例分开列出 开发者-1/开发者-2）。编辑时用 issue.taskId（任务筛选中可为空）。
  const assigneeTaskId = taskId || editing?.taskId || "";
  const taskDetailQuery = useQuery({
    queryKey: ["task", assigneeTaskId],
    queryFn: () => api.get<{ instances: TaskAssigneeOption[] }>(`/tasks/${assigneeTaskId}`),
    enabled: !!assigneeTaskId,
    retry: false,
  });
  const assigneeAgents: { id: string; name: string; role: string | null }[] = useMemo(
    () =>
      (taskDetailQuery.data?.instances ?? []).map((i) => ({
        id: i.id,
        name: i.alias ?? i.name,
        role: i.role,
      })),
    [taskDetailQuery.data],
  );

  // 创建：POST /issues
  const createMutation = useMutation({
    mutationFn: (payload: CreateIssuePayload) => api.post<IssueItem>("/issues", payload),
    onSuccess: () => {
      setFormOpen(false);
      setFormError(null);
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => {
      setFormError(isApiError(err) ? err.message : "创建失败，请稍后重试");
    },
  });

  // 编辑：PATCH /issues/:id
  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateIssuePayload }) =>
      api.patch<IssueItem>(`/issues/${id}`, payload),
    onSuccess: () => {
      setFormOpen(false);
      setFormError(null);
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => {
      setFormError(isApiError(err) ? err.message : "保存失败，请稍后重试");
    },
  });

  // 删除：DELETE /issues/:id（软删）
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete<{ id: string; deleted: boolean }>(`/issues/${id}`),
    onSuccess: () => {
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
  });

  const handleFormSubmit = (payload: CreateIssuePayload | UpdateIssuePayload) => {
    if (editing) {
      updateMutation.mutate({ id: editing.id, payload: payload as UpdateIssuePayload });
    } else {
      createMutation.mutate(payload as CreateIssuePayload);
    }
  };

  return (
    <div
      data-testid="issues-root"
      style={{
        flex: 1,
        minHeight: 0,
        position: "relative",
        display: "flex",
        flexDirection: "column",
        backgroundColor: neutral[50],
        fontFamily: fontFamily.body,
        overflow: "auto",
      }}
    >
      <main style={{ flex: 1, minHeight: 0, padding: `${space.xl}px` }}>
        <div
          style={{
            maxWidth: layout.normal,
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: space.lg,
          }}
        >
          {/* ① 工具条：团队筛选 + 任务筛选 + 状态筛选 + 新建按钮 */}
          <div data-testid="issues-toolbar" style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
            {/* 团队筛选下拉（全局入口进入时默认首个可见团队，可切换） */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <span aria-hidden style={{ fontSize: fontSize.md, color: neutral[500], lineHeight: 1 }}>◎</span>
              <select
                data-testid="issue-team-select"
                aria-label="选择团队"
                value={teamId ?? ""}
                onChange={(e) => setTeamId(e.target.value || null)}
                disabled={teamsQuery.isPending || teams.length === 0}
                style={{
                  border: "none",
                  background: "transparent",
                  fontSize: fontSize.md,
                  color: neutral[800],
                  fontFamily: fontFamily.body,
                  cursor: "pointer",
                  maxWidth: 200,
                }}
              >
                {teams.length === 0 && (
                  <option value="">{teamsQuery.isPending ? "团队加载中…" : "暂无团队"}</option>
                )}
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </div>
            {/* 任务筛选下拉（teamId 下任务） */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <span aria-hidden style={{ fontSize: fontSize.md, color: neutral[500], lineHeight: 1 }}>▤</span>
              <select
                data-testid="issue-task-select"
                value={taskId}
                onChange={(e) => setTaskId(e.target.value)}
                disabled={tasksQuery.isPending}
                style={{
                  border: "none",

                  background: "transparent",
                  fontSize: fontSize.md,
                  color: neutral[800],
                  fontFamily: fontFamily.body,
                  cursor: "pointer",
                }}
              >
                <option value="">{tasksQuery.isPending ? "任务加载中…" : "全部任务"}</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </div>

            {/* 状态筛选下拉 */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <span aria-hidden style={{ fontSize: fontSize.md, color: neutral[500], lineHeight: 1 }}>◔</span>
              <select
                data-testid="issue-status-select"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as StatusFilterKey)}
                style={{
                  border: "none",

                  background: "transparent",
                  fontSize: fontSize.md,
                  color: neutral[800],
                  fontFamily: fontFamily.body,
                  cursor: "pointer",
                }}
              >
                {STATUS_FILTERS.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.label}
                  </option>
                ))}
              </select>
            </div>

            {/* 新建按钮：已选任务即显示（issue 是任务内协作，任务成员可建） */}
            {taskId && (
              <button
                type="button"
                data-testid="issue-create-button"
                onClick={() => {
                  setEditing(null);
                  setFormError(null);
                  setFormOpen(true);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: space.xs,
                  marginLeft: "auto",
                  padding: `${space.sm}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.md,
                  fontWeight: 500,
                  cursor: "pointer",
                  boxShadow: "0 6px 16px color-mix(in srgb, var(--color-primary) 30%, transparent)",
                  fontFamily: fontFamily.body,
                }}
              >
                <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>＋</span>
                新建 Issue
              </button>
            )}
          </div>

          {/* ② 列表区：团队加载/失败/为空 → 对应状态；否则展示所选团队（或所选任务）的 Issue 列表 */}
          {teamsQuery.isError && teams.length === 0 ? (
            <QueryErrorState
              testid="issues-teams-error"
              message={isApiError(teamsQuery.error) ? teamsQuery.error.message : "加载团队列表失败，请重试"}
              onRetry={() => void teamsQuery.refetch()}
            />
          ) : teamsQuery.isPending ? (
            <div
              data-testid="issues-loading"
              style={{ fontSize: fontSize.md, color: neutral[500], padding: `${space.xxl}px 0`, textAlign: "center" }}
            >
              加载中…
            </div>
          ) : teams.length === 0 ? (
            <EmptyState
              title="还没有团队"
              description="先创建或加入团队后，再管理团队任务的 Issue"
              icon={<span aria-hidden style={{ fontSize: 26 }}>☰</span>}
            />
          ) : !teamId ? (
            /* 有团队但尚未选中（自动选中的过渡帧）：引导选择 */
            <div
              data-testid="issues-no-task"
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.xxl}px`,
                textAlign: "center",
                borderRadius: radius.lg,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.md,
              }}
            >
              <span aria-hidden style={{ fontSize: 26, color: neutral[300] }}>☰</span>
              <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[700] }}>请先选择团队</div>
              <div style={{ fontSize: fontSize.md, color: neutral[500] }}>
                在工具条选择团队，即可查看与管理该团队所有任务的 issue
              </div>
            </div>
          ) : issuesQuery.isPending ? (
            <div
              data-testid="issues-loading"
              style={{ fontSize: fontSize.md, color: neutral[500], padding: `${space.xxl}px 0`, textAlign: "center" }}
            >
              加载中…
            </div>
          ) : issuesQuery.isError ? (
            <div
              data-testid="issues-error"
              role="alert"
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: space.md,
                padding: `${space.xl}px`,
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: fontSize.md, color: "#DC2626" }}>
                {isApiError(issuesQuery.error) ? issuesQuery.error.message : "加载 issue 列表失败"}
              </div>
              <button
                type="button"
                data-testid="issues-retry"
                onClick={() => issuesQuery.refetch()}
                style={{
                  padding: `${space.sm}px ${space.lg}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.md,
                  fontWeight: 500,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                重试
              </button>
            </div>
          ) : (
            /* 白卡列表容器 + 表头 + 数据行 */
            <div
              data-testid="issue-list"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
                padding: space.md,
                borderRadius: radius.lg,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.md,
              }}
            >
              {/* 列表头 */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.md,
                  padding: `${space.sm}px ${space.md}px`,
                }}
              >
                <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[900] }}>{taskId ? "任务 Issue" : "团队 Issue"}</span>
                <span
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    backgroundColor: neutral[50],
                    border: `1px solid ${neutral[200]}`,
                    borderRadius: radius.pill,
                    padding: "2px 10px",
                    fontFamily: fontFamily.mono,
                  }}
                >
                  {issuesQuery.data?.total ?? 0} 个 issue
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  {taskId ? (tasks.find((t) => t.id === taskId)?.title ?? taskId) : "全部任务"}
                </span>
              </div>

              {issues.map((issue) => (
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  agents={assigneeAgents}
                  onEdit={(i) => {
                    setEditing(i);
                    setFormError(null);
                    setFormOpen(true);
                  }}
                  onDelete={setDeleteTarget}
                  onOpenDetail={(i) => setDetailIssueId(i.id)}
                />
              ))}

              {issues.length === 0 && (
                <EmptyState
                  title="暂无 Issue"
                  description={taskId ? "该任务还没有 issue，点击「新建 Issue」创建第一条（如需求 / 缺陷）" : "该团队还没有 issue"}
                  icon={<span aria-hidden>☰</span>}
                />
              )}
            </div>
          )}
        </div>
      </main>

      {/* 创建 / 编辑弹窗 */}
      <IssueFormModal
        open={formOpen}
        editing={editing}
        taskId={taskId}
        agents={assigneeAgents}
        submitting={createMutation.isPending || updateMutation.isPending}
        error={formError}
        onClose={() => {
          setFormOpen(false);
          setFormError(null);
        }}
        onSubmit={handleFormSubmit}
      />

      {/* 删除确认 */}
      <ConfirmDialog
        open={!!deleteTarget}
        testid="issue-delete"
        title={`删除 Issue「${deleteTarget?.title ?? ""}」？`}
        description="删除后该 issue 将从列表移除（软删，不影响任务与其他 issue）。"
        confirmLabel="确认删除"
        pendingLabel="删除中…"
        danger
        submitting={deleteMutation.isPending}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
        }}
      />

      {/* Issue 详情弹窗（is_0000000012：列表行主列点击） */}
      <IssueDetailModal
        issueId={detailIssueId}
        open={!!detailIssueId}
        onClose={() => setDetailIssueId(null)}
        agents={assigneeAgents}
        onChanged={() => queryClient.invalidateQueries({ queryKey: ["issues"] })}
      />
    </div>
  );
}
