/**
 * 群聊历史整理 API（管理员专用，物理删除）
 * =============================================
 * DELETE /api/v1/messages {ids}                      — 勾选消息批量删除
 * DELETE /api/v1/channels/:id/messages?from=&to=     — 按时间范围清理频道消息
 * DELETE /api/v1/channels/:id/messages/all           — 清空群聊历史（消息 + 各 Agent 的 vteam 会话）
 */
import { api } from "@/lib/api";

export const messagesApi = {
  deleteMany(ids: string[]): Promise<{ deleted: number }> {
    return api.delete<{ deleted: number }>("/messages", { body: { ids } });
  },
  cleanup(
    channelId: string,
    from: string,
    to: string,
  ): Promise<{ deleted: number }> {
    return api.delete<{ deleted: number }>(`/channels/${channelId}/messages`, {
      query: { from, to },
    });
  },
  /** 清空整个群聊历史：消息 + 该团队各 Agent 在 vteam 的会话（不含私聊/opencode） */
  clearAll(channelId: string): Promise<{ messages: number; sessions: number }> {
    return api.delete<{ messages: number; sessions: number }>(
      `/channels/${channelId}/messages/all`,
    );
  },
};
