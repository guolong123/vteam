/**
 * 全局通知 API 封装（global-notify 域）
 * =============================================
 * 对齐 server/src/global-notify：站内通知列表/已读/清空/删除、用户设置、
 * 用户级渠道绑定（绑定/解绑/测试发送）。所有方法经 web/lib/api 统一鉴权与错误归一。
 */
import { api } from "@/lib/api";

/** 通知行（对齐 server NotificationDto）。 */
export interface NotificationItem {
  id: string;
  type: "mention" | "group_all_stopped" | string;
  title: string;
  body: string | null;
  teamId: string | null;
  channelId: string | null;
  messageId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationListResult {
  items: NotificationItem[];
  unread: number;
}

/** 用户通知设置（对齐 server UserNotificationSetting）。 */
export interface NotificationSettings {
  mentionMe: boolean;
  mentionAll: boolean;
  groupStopped: boolean;
  quietEnabled: boolean;
  quietFrom: string;
  quietTo: string;
}

/** 用户 ↔ 渠道绑定行（服务端 join notification_channels 后的投影）。 */
export interface ChannelBinding {
  notificationChannelId: string;
  name: string;
  type: string;
  enabled: boolean;
  lastStatus: string | null;
  lastError: string | null;
  mentionEnabled: boolean;
  groupStoppedEnabled: boolean;
}

/** 集成页可选渠道（绑定弹窗候选列表；config/secrets 不下发）。 */
export interface BindableChannel {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
}

export const globalNotifyApi = {
  list: (params?: {
    type?: string;
    status?: "unread" | "read";
    limit?: number;
  }) =>
    api.get<NotificationListResult>("/global-notify/notifications", {
      query: params,
    }),

  markRead: (ids?: string[]) =>
    api.post<{ count: number }>("/global-notify/notifications/read-all", ids ? { ids } : {}),

  clearRead: () =>
    api.post<{ count: number }>("/global-notify/notifications/clear-read"),

  remove: (id: string) =>
    api.delete<{ ok: boolean }>(`/global-notify/notifications/${id}`),

  getSettings: () => api.get<NotificationSettings>("/global-notify/settings"),

  updateSettings: (patch: Partial<NotificationSettings>) =>
    api.patch<NotificationSettings>("/global-notify/settings", patch),

  listBindings: () =>
    api.get<ChannelBinding[]>("/global-notify/channel-bindings"),

  bindChannel: (input: {
    notificationChannelId: string;
    mentionEnabled?: boolean;
    groupStoppedEnabled?: boolean;
  }) => api.post<unknown>("/global-notify/channel-bindings", input),

  unbindChannel: (channelId: string) =>
    api.delete<{ ok: boolean }>(`/global-notify/channel-bindings/${channelId}`),

  testChannel: (channelId: string) =>
    api.post<{ ok: boolean; externalId: string | null }>(
      `/global-notify/channel-bindings/${channelId}/test`,
    ),

  /** 集成渠道候选列表（绑定弹窗用；复用集成页只读端点，返回数组）。 */
  listChannels: () => api.get<BindableChannel[]>("/notification-channels"),
};
