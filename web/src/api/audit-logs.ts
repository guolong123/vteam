/**
 * 审计日志 API 封装（系统管理 · 审计日志页）
 * 对齐 server /audit-logs：GET 列表（分类/级别/操作者/对象/关键字/时间范围 + 分页）、
 * GET /audit-logs/:id 详情；全部 AdminGuard。
 */
import { api } from "@/lib/api";

export interface AuditLogItem {
  id: string;
  workspaceId?: string;
  actorType: string;
  actorId: string;
  action: string;
  category: string;
  severity: string;
  target: string;
  summary: string;
  metadata?: unknown;
  createdAt: string;
}

export interface AuditLogsResponse {
  items: AuditLogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AuditLogsListParams {
  category?: string;
  severity?: string;
  actorType?: string;
  action?: string;
  actorId?: string;
  target?: string;
  query?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export const auditLogsApi = {
  list(params: AuditLogsListParams): Promise<AuditLogsResponse> {
    return api.get<AuditLogsResponse>("/audit-logs", {
      query: params as Record<string, string | number | boolean | undefined>,
    });
  },
  get(id: string): Promise<AuditLogItem> {
    return api.get<AuditLogItem>(`/audit-logs/${id}`);
  },
};
