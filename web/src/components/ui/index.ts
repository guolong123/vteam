/**
 * 共享 UI 组件库统一出口
 * =============================================
 * 8 个组件从 docs/agent-platform/prototypes/_shared/components.tsx 原样迁移，
 * 结构 / 样式 / data-testid 与原型一致，token 引用统一走 src/theme/tokens.ts。
 *
 * 引入方式：
 *   import { AgentAvatar, ChatBubble, ... } from "@/src/components/ui";
 */
export { AgentAvatar } from "./agent-avatar";
export type { AgentAvatarProps } from "./agent-avatar";
export { AgentBadge } from "./agent-badge";
export type { AgentBadgeProps } from "./agent-badge";
export { ChatBubble, AttachmentCard } from "./chat-bubble";
export type { ChatBubbleProps, ChatMessageType, ChatBubbleAttachment } from "./chat-bubble";
export { Markdown } from "./markdown";
export { MessageIdentity } from "./message-identity";
export type { MessageIdentityProps } from "./message-identity";
export { MessageInput } from "./message-input";
export type {
  MessageInputProps,
  MessageInputHandle,
  MentionableAgent,
  MessageMention,
  SendMessagePayload,
} from "./message-input";
export { StatusBadge } from "./status-badge";
export type { StatusBadgeProps } from "./status-badge";
export { EmptyState } from "./empty-state";
export { QueryErrorState } from "./query-error-state";
export type { QueryErrorStateProps } from "./query-error-state";
export { InlineNotice } from "./inline-notice";
export type { InlineNoticeProps, InlineNoticeKind } from "./inline-notice";
export { Skeleton, SkeletonLine } from "./skeleton";
export type { SkeletonProps } from "./skeleton";
export { Toast } from "./toast";
export type { ToastProps } from "./toast";
export { SearchableSelect } from "./searchable-select";
export type { SearchableOption, SearchableSelectProps } from "./searchable-select";
export type { EmptyStateProps } from "./empty-state";
export { ConfirmDialog } from "./confirm-dialog";
export type { ConfirmDialogProps } from "./confirm-dialog";
export { UpgradeCommandDialog } from "./upgrade-command-dialog";
export type { UpgradeCommandDialogProps } from "./upgrade-command-dialog";
export { Pagination } from "./pagination";
export type { PaginationProps } from "./pagination";
export { PageWindow } from "./page-window";
export type { PageWindowProps } from "./page-window";
export { SegmentedTabs } from "./segmented-tabs";
export type { SegmentedTabsProps, SegmentTabItem } from "./segmented-tabs";
export { RowAction, RowActions } from "./row-action";
export type { RowActionProps, RowActionTone } from "./row-action";
export { PrimaryButton } from "./primary-button";
export type { PrimaryButtonProps } from "./primary-button";
export { Button } from "./button";
export type { ButtonProps, ButtonVariant, ButtonSize } from "./button";
export { Input } from "./input";
export type { InputProps } from "./input";
export { Badge } from "./badge";
export type { BadgeProps, BadgeTone } from "./badge";
export { Card } from "./card";
export type { CardProps } from "./card";
export { DateTimePicker } from "./date-time-picker";
export type { DateTimePickerProps } from "./date-time-picker";
export { SectionTitle, SectionLabel } from "./section-title";
export type { SectionTitleProps } from "./section-title";
export { MetricCard } from "./metric-card";
export type { MetricCardProps } from "./metric-card";
