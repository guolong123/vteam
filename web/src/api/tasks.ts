/**
 * 任务历史列表 API 封装（/tasks 页）。
 *
 * 对齐 server/src/tasks：GET /tasks?teamId=&status=&priority=&keyword=&page=&pageSize=
 * 可见性由服务端控制：无 teamId 返回当前用户可见团队任务（管理员=当前空间全部团队，
 * 普通用户=已加入团队）；传 teamId 时校验团队成员（管理员豁免）。
 */
import { api } from "@/lib/api";
import type { TaskApiStatus } from "@/src/types/task-status";

export interface TaskHistoryItem {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  status: TaskApiStatus;
  teamId: string | null;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  pendingReviewAt: string | null;
  completedAt: string | null;
  archivedAt: string | null;
}

export interface TaskListResponse {
  items: TaskHistoryItem[];
  total: number;
  page: number;
  pageSize: number;
}

export const tasksApi = {
  list(params: {
    teamId?: string;
    status?: string;
    priority?: string;
    keyword?: string;
    page?: number;
    pageSize?: number;
  }): Promise<TaskListResponse> {
    return api.get<TaskListResponse>("/tasks", { query: params });
  },
};
