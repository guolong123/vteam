/**
 * QueryErrorState：查询失败态（错误文案 + 重试）
 *
 * 统一各页列表/面板「请求失败显示成空数据」或「只有一行红字无重试」的问题。
 * - 默认形态：居中卡片，用于列表/表格主体区域；
 * - compact：左对齐紧凑形态，用于会话侧栏、消息区等窄容器。
 */
import type { CSSProperties } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

export interface QueryErrorStateProps {
  /** 用户可读的失败原因（通常取 ApiError.message，或带兜底文案） */
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestid?: string;
  testid?: string;
  /** 窄容器紧凑形态（左对齐、padding 更小） */
  compact?: boolean;
  style?: CSSProperties;
}

export function QueryErrorState({
  message,
  onRetry,
  retryLabel = "重试",
  retryTestid,
  testid,
  compact = false,
  style,
}: QueryErrorStateProps) {
  return (
    <div
      data-testid={testid ?? "query-error-state"}
      role="alert"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: compact ? "flex-start" : "center",
        justifyContent: "center",
        gap: compact ? space.sm : space.md,
        padding: compact ? space.lg : space.xl,
        textAlign: compact ? "left" : "center",
        ...baseFont,
        ...style,
      }}
    >
      <div
        style={{
          fontSize: fontSize.sm,
          color: "var(--color-danger-text)",
          lineHeight: 1.6,
        }}
      >
        {message}
      </div>
      {onRetry && (
        <button
          type="button"
          data-testid={retryTestid}
          onClick={onRetry}
          style={{
            padding: `6px ${space.lg}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[600],
            fontSize: fontSize.sm,
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          {retryLabel}
        </button>
      )}
    </div>
  );
}
