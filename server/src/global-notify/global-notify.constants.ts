/**
 * 全局通知域常量（global-notify）。
 *
 * 两类触发器（原型 docs/agent-platform/prototypes/global-notify*）：
 * - mention：群消息 mentions 命中 {type:'user', userId}（@我）或 {type:'all'}（@所有人）；
 * - group_all_stopped：团队群内全部 agent 会话停止（episode 状态机，见 scheduler）。
 */
export const NOTIFICATION_ID_PREFIX = 'ntf';

export const GLOBAL_NOTIFY_TYPE = {
  MENTION: 'mention',
  GROUP_ALL_STOPPED: 'group_all_stopped',
} as const;
export type GlobalNotifyType =
  (typeof GLOBAL_NOTIFY_TYPE)[keyof typeof GLOBAL_NOTIFY_TYPE];

/** SSE 事件名以 EVENT_TYPES.NOTIFICATION_CREATED（common/constants/event.constants）为单源。 */

/** 全停 episode 判定宽限：running→全停 后持续该时长才通知（防回合间短暂空闲误报）。 */
export const GROUP_STOPPED_GRACE_MS_DEFAULT = 2 * 60 * 1000;
/** episode 扫描周期。 */
export const GROUP_STOPPED_SCAN_INTERVAL_MS = 60 * 1000;

/** 外部渠道推送的 delivery kind（NotificationDelivery.kind 审计维度）。 */
export const GLOBAL_NOTIFY_DELIVERY_KIND = 'global_notify';

/** 通知摘要正文截断长度。 */
export const NOTIFICATION_BODY_EXCERPT = 200;
