/**
 * 定时唤醒 API（POST /api/v1/hooks）
 * =============================================
 * 与 Agent 的 MCP `hook_register` 共用同一套执行链路；本封装给 /system/triggers
 * 的「新建定时任务」对话框使用：一次性 / 每天 / 每周 / 每 N 小时唤醒指定席位。
 */
import { api } from "@/lib/api";

export interface CreateHookPayload {
  teamId: string;
  targetInstanceId: string;
  wakeText: string;
  /** ISO 8601 首次触发时刻（至少 1 分钟后） */
  dueAt: string;
  /** 重复周期毫秒；不传/0 = 一次性 */
  repeatIntervalMs?: number | null;
  /** 重复次数上限；不传 = 不限（受 90 天生命周期约束） */
  repeatMaxFires?: number | null;
}

export interface CreatedHook {
  hookId: string;
  triggerId: string | null;
  status: string;
  kind: string;
  dueAt: string;
  expiresAt: string;
  repeatIntervalMs: number | null;
  repeatMaxFires: number | null;
  teamName: string;
  targetName: string;
  channelId: string;
}

export const hooksApi = {
  create(payload: CreateHookPayload): Promise<CreatedHook> {
    return api.post<CreatedHook>("/hooks", payload);
  },
};
