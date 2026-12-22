/**
 * 任务详情域共享类型（任务详情页 / 团队会话页 / 抽屉复用）。
 * 对齐 server DTO：TasksService.toTaskDto / toArtifactListItem / issues.
 */
import type { RoleKey } from "@/src/theme/tokens";

/** 后端七态（唯一定义见 `@/src/types/task-status`，此处透传重导出供既有调用方兼容）。 */
export type { TaskApiStatus } from "@/src/types/task-status";
import type { TaskApiStatus } from "@/src/types/task-status";

/** 任务实例（T5 角色/实例分离：toTaskDto.instances 条目，main=主实例）。 */
export interface TaskInstance {
  id: string;
  agentId: string;
  alias: string | null;
  seq: number;
  name: string;
  role: string | null;
  main: boolean;
  enabled?: boolean | null;
  /** 实例覆盖模型（null=跟随模板默认；成员面板 chip 显示用）。 */
  overrideModelId?: string | null;
  /** 会话状态快照（sessions.status 真实源：running=工作中 / idle=空闲；无会话=null）。 */
  sessionStatus: string | null;
  /** 实例会话 id。 */
  sessionId: string | null;
  /** 会话当前实际绑定的 worker id（null = 尚无会话 / 未绑定任何节点）。
   *  与成员级首选 worker 可能不一致：服务端在下一次派发时才迁移会话，
   *  且仅当目标节点当前可用。 */
  currentWorkerId?: string | null;
}

export interface TaskDetail {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  status: TaskApiStatus;
  mainAgentMemberId: string | null;
  managedMode: boolean;
  backgroundDocs: unknown[];
  teamAgentIds: string[];
  instances: TaskInstance[];
  teamId: string | null;
  resetAfterComplete?: boolean | null;
  longRunning?: boolean | null;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  pendingReviewAt: string | null;
  completedAt: string | null;
  archivedAt: string | null;
}

/** 产出物 API 类型（对齐 ARTIFACT_TYPES：text/doc/file）。 */
export type ArtifactApiType = "text" | "doc" | "file";

/** GET /tasks/:id/artifacts 列表项（对齐 toArtifactListItem）。 */
export interface ArtifactItem {
  id: string;
  taskId: string;
  type: ArtifactApiType;
  title: string;
  currentVersion: number;
  acceptedFlag: boolean;
  authorAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  fileUrl?: string;
  /** 当前版本文件扩展名（小写；doc/file 且可识别时返回）。 */
  fileExt?: string;
}

/** GET /tasks/:id/artifacts 分页响应。 */
export interface ArtifactsResponse {
  items: ArtifactItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** 文档类型筛选值（按当前版本文件扩展名归类；text=结论文本）。 */
export type ArtifactDocType =
  | "md"
  | "word"
  | "excel"
  | "ppt"
  | "pdf"
  | "html"
  | "image"
  | "code"
  | "text"
  | "other";

/** 任务面板产出物筛选/排序状态（精简方案：文档类型 + 验收状态；创建时间/更新时间排序）。 */
export interface TaskArtifactFilterState {
  docType: "all" | ArtifactDocType;
  accepted: "all" | "true" | "false";
  sortBy: "createdAt" | "updatedAt";
  sortOrder: "asc" | "desc";
}

export const DEFAULT_TASK_ARTIFACT_FILTERS: TaskArtifactFilterState = {
  docType: "all",
  accepted: "all",
  sortBy: "createdAt",
  sortOrder: "desc",
};

/** Issue 优先级（与任务优先级同口径）。 */
export type IssuePriority = "high" | "medium" | "low";

/** GET /issues 列表项。 */
export interface TaskIssueItem {
  id: string;
  taskId: string;
  title: string;
  status: "open" | "in_progress" | "resolved" | "closed" | "rejected";
  priority?: IssuePriority;
  createdAt?: string;
}

/** 任务面板 Issue 列表筛选/排序状态。 */
export interface TaskIssueFilterState {
  status: "all" | TaskIssueItem["status"];
  priority: "all" | IssuePriority;
  sortBy: "createdAt" | "priority" | "status";
  sortOrder: "asc" | "desc";
}

export const DEFAULT_TASK_ISSUE_FILTERS: TaskIssueFilterState = {
  status: "all",
  priority: "all",
  sortBy: "createdAt",
  sortOrder: "desc",
};

/** issue 优先级中文标签与徽章主题。 */
export const ISSUE_PRIORITY_BADGE: Record<
  IssuePriority,
  { label: string; color: string; bg: string; border: string }
> = {
  high: {
    label: "高优先",
    color: "var(--color-danger-text)",
    bg: "rgba(239,68,68,0.08)",
    border: "rgba(239,68,68,0.22)",
  },
  medium: {
    label: "中优先",
    color: "#D97706",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.24)",
  },
  low: {
    label: "低优先",
    color: "var(--color-neutral-500)",
    bg: "var(--color-neutral-100)",
    border: "var(--color-neutral-200)",
  },
};

/** GET /issues?taskId= 分页响应。 */
export interface TaskIssuesResponse {
  items: TaskIssueItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** issue 状态排序优先级（待办在前）。 */
export const ISSUE_STATUS_ORDER: Record<TaskIssueItem["status"], number> = {
  open: 0,
  in_progress: 1,
  resolved: 2,
  closed: 3,
  rejected: 4,
};

/** issue 状态徽章主题。 */
export const ISSUE_STATUS_BADGE: Record<TaskIssueItem["status"], { label: string; color: string; bg: string; border: string }> = {
  open: { label: "待处理", color: "var(--color-neutral-600)", bg: "var(--color-neutral-50)", border: "var(--color-neutral-300)" },
  in_progress: { label: "进行中", color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 22%, transparent)" },
  resolved: { label: "已解决", color: "var(--color-success-text)", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
  closed: { label: "已关闭", color: "var(--color-neutral-500)", bg: "var(--color-neutral-100)", border: "var(--color-neutral-200)" },
  rejected: { label: "已拒绝", color: "var(--color-danger-text)", bg: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.22)" },
};

/** 产出物类型四色：结论文本=紫 / 文档=蓝 / 文件=绿 / 计划=青。 */
export const ARTIFACT_TYPE_THEME: Record<ArtifactApiType, { color: string }> = {
  text: { color: "#7C3AED" },
  doc: { color: "var(--color-primary)" },
  file: { color: "var(--color-success-text)" },
};

/** 产出物类型中文名。 */
export const ARTIFACT_TYPE_LABEL: Record<ArtifactApiType, string> = {
  text: "结论文本",
  doc: "文档",
  file: "文件",
};

/** slug 规范实现见 `@/src/lib/artifact-slug`（web 侧唯一定义）；
 *  此处纯透传重导出，供既有调用方（团队会话页深链）兼容，T11 后按需直引新路径。 */
export { docIdFor, toDocSlug } from "@/src/lib/artifact-slug";

/** 成员展示项（TeamMembersPanel agents 元素形状）。 */
export interface MemberView {
  id: string;
  instanceId?: string;
  name: string;
  role: RoleKey;
  seq?: number;
  main?: boolean;
  enabled?: boolean | null;
  overrideModelId?: string | null;
  /** 成员级首选 worker id（null = 跟随团队级选择）。 */
  preferredWorkerId?: string | null;
  /** 成员会话当前实际绑定的 worker id（null = 尚无会话 / 未绑定任何节点）。 */
  currentWorkerId?: string | null;
}
