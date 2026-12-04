/**
 * 群聊历史整理 API（管理员专用，物理删除）
 * =============================================
 * DELETE /api/v1/messages {ids}                      — 勾选消息批量删除
 * DELETE /api/v1/channels/:id/messages?from=&to=     — 按时间范围清理频道消息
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
};
