/**
 * 平台反馈 API 封装（platform-feedback 域）
 * =============================================
 * 对齐 server/src/feedback：GET /feedback 分页检索（status / category / severity /
 * target / query / taskId / deleted / page / pageSize）、GET /feedback/export
 * （同筛选导出 CSV 文本）、GET /feedback/:id（详情，含已软删行）、PATCH
 * /feedback/:id（AdminGuard 审核流转：status / reviewNote / duplicateOf）、
 * DELETE /feedback/:id（**软删**，列表默认不可见）。
 *
 * 写入主通道是 Agent 侧 MCP 工具（vteam_feedback_report / vteam_feedback_list，
 * 白名单恒放行）；本封装只承载**人工审核面**，不开放人工上报。
 * 所有方法经 web/lib/api 统一鉴权与错误归一。
 */
import { api } from "@/lib/api";

/** 反馈类别（与 server FEEDBACK_CATEGORIES 对齐）。 */
export type FeedbackCategory =
  | "platform_mechanism"
  | "platform_tool"
  | "external_tool"
  | "model"
  | "other";

/** 严重度（与 server FEEDBACK_SEVERITIES 对齐）。 */
export type FeedbackSeverity = "blocker" | "major" | "minor" | "suggestion";

/** 状态（与 server FEEDBACK_STATUSES 对齐）。 */
export type FeedbackStatus =
  | "new"
  | "triaged"
  | "accepted"
  | "rejected"
  | "duplicate"
  | "fixed";

/** GET /feedback 条目（对齐 FeedbackService.findAll 返回的完整行）。 */
export interface FeedbackItem {
  id: string;
  category: FeedbackCategory;
  target?: string | null;
  severity: FeedbackSeverity;
  title: string;
  /** 正文：现象 + 复现 + 期望。 */
  content: string;
  /** 原始报错/返回值片段（字符串或对象；上报方已脱敏）。 */
  evidence?: unknown;
  // 溯源上下文（软关联，可空）
  teamId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  // 上报者（best-effort，可空）
  createdBy?: string | null;
  sourceType: string;
  sourceAgentId?: string | null;
  sourceInstanceId?: string | null;
  // 审核
  status: FeedbackStatus;
  /** status=duplicate 时指向原始反馈 id（软引用）。 */
  duplicateOf?: string | null;
  reviewNote?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GET /feedback 分页响应。 */
export interface FeedbacksResponse {
  items: FeedbackItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** GET /feedback 检索参数。undefined 键由 api 层自动从 query string 省略。 */
export type FeedbacksListParams = {
  status?: FeedbackStatus | "";
  category?: FeedbackCategory | "";
  severity?: FeedbackSeverity | "";
  /** 对象模糊匹配（target contains）。 */
  target?: string;
  /** 标题/正文模糊搜索。 */
  query?: string;
  /** 按来源任务过滤。 */
  taskId?: string;
  /** 软删过滤：true=仅已软删，false/undefined=仅活跃。 */
  deleted?: boolean;
  page?: number;
  pageSize?: number;
};

/**
 * PATCH /feedback/:id 载荷（AdminGuard）。状态流转合法性由服务端按
 * FEEDBACK_TRANSITIONS 校验（非法 → 409 FEEDBACK_TRANSITION_INVALID）；
 * status=duplicate 必须同时给 duplicateOf（指向存在的活跃行，否则 400）。
 */
export interface FeedbackUpdatePayload {
  status?: FeedbackStatus;
  /** 审核备注（拒绝理由/处理说明）。 */
  reviewNote?: string;
  /** status=duplicate 时指向的原始反馈 id。 */
  duplicateOf?: string;
}

export const feedbackApi = {
  /** 分页检索反馈。 */
  list(params: FeedbacksListParams): Promise<FeedbacksResponse> {
    return api.get<FeedbacksResponse>("/feedback", {
      query: params as Record<string, string | number | boolean | undefined>,
    });
  },
  /**
   * 按当前筛选导出全部反馈（CSV 文本，不分页；服务端带 UTF-8 BOM）。
   * 与 list 共用 status/category/severity/target/query/taskId/deleted 过滤。
   */
  exportCsv(
    params: Omit<FeedbacksListParams, "page" | "pageSize">,
  ): Promise<string> {
    return api.get<string>("/feedback/export", {
      query: params as Record<string, string | number | boolean | undefined>,
      parse: "text",
    });
  },
  /** 详情（含已软删行——管理页需要看到软删历史）。 */
  get(id: string): Promise<FeedbackItem> {
    return api.get<FeedbackItem>(`/feedback/${id}`);
  },
  /** 审核流转（状态机校验 + 审核备注）。 */
  update(id: string, payload: FeedbackUpdatePayload): Promise<FeedbackItem> {
    return api.patch<FeedbackItem>(`/feedback/${id}`, payload);
  },
  /**
   * 软删反馈（DELETE /feedback/:id）：写 deletedAt，列表默认不可见；
   * 不存在/已软删 → 404 FEEDBACK_NOT_FOUND。
   */
  remove(id: string): Promise<FeedbackItem> {
    return api.delete<FeedbackItem>(`/feedback/${id}`);
  },
};
