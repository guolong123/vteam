/**
 * InlineNotice：页面内操作反馈条（成功 / 错误 / 提示）
 *
 * 统一各页各自手写的 notice 样式：颜色语义一致（成功绿 / 错误红 / 提示主色），
 * 错误用 role="alert"、其余用 role="status"，保留 data-kind 便于样式与测试断言。
 */
import type { CSSProperties, ReactNode } from "react";
import {
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

export type InlineNoticeKind = "success" | "error" | "info";

export interface InlineNoticeProps {
  kind?: InlineNoticeKind;
  /** 文案（也可通过 children 传节点） */
  text?: string;
  children?: ReactNode;
  testid?: string;
  onClose?: () => void;
  closeLabel?: string;
  style?: CSSProperties;
}

const THEME: Record<
  InlineNoticeKind,
  { bg: string; border: string; color: string; icon: string }
> = {
  success: {
    bg: "rgba(16,185,129,0.10)",
    border: "1px solid rgba(16,185,129,0.28)",
    color: "#065F46",
    icon: "✓",
  },
  error: {
    bg: "var(--color-danger-soft)",
    border: "1px solid rgba(239,68,68,0.22)",
    color: "var(--color-danger-text)",
    icon: "⚠",
  },
  info: {
    bg: "var(--color-accent-soft)",
    border:
      "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
    color: "var(--color-accent-text)",
    icon: "i",
  },
};

export function InlineNotice({
  kind = "info",
  text,
  children,
  testid,
  onClose,
  closeLabel = "关闭提示",
  style,
}: InlineNoticeProps) {
  const theme = THEME[kind];
  return (
    <div
      data-testid={testid ?? "inline-notice"}
      data-kind={kind}
      role={kind === "error" ? "alert" : "status"}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: space.sm,
        padding: `${space.sm}px ${space.md}px`,
        borderRadius: radius.md,
        backgroundColor: theme.bg,
        border: theme.border,
        color: theme.color,
        fontSize: fontSize.sm,
        fontWeight: 500,
        lineHeight: 1.6,
        fontFamily: fontFamily.body,
        ...style,
      }}
    >
      <span aria-hidden style={{ fontWeight: 700, flexShrink: 0 }}>
        {theme.icon}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>{children ?? text}</span>
      {onClose && (
        <button
          type="button"
          aria-label={closeLabel}
          onClick={onClose}
          style={{
            border: "none",
            background: "none",
            color: "currentColor",
            opacity: 0.7,
            cursor: "pointer",
            fontSize: fontSize.sm,
            padding: 0,
            lineHeight: 1.6,
            fontFamily: fontFamily.body,
            flexShrink: 0,
          }}
        >
          ✕
        </button>
      )}
    </div>
  );
}
