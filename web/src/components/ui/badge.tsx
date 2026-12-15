/**
 * Badge：统一状态/标签徽章（P3-1 组件样式收敛）
 * =============================================
 * 收口各页自行拼的「pill 底色 + 边框 + 文字」三元组（triggers / 任务状态 / 来源标记等）。
 * tone 映射语义色 token；dot 用于状态徽章左侧圆点。
 */
import type { CSSProperties, ReactNode } from "react";
import { neutral, radius, fontSize, fontFamily } from "@/src/theme/tokens";

export type BadgeTone =
  | "neutral"
  | "brand"
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "purple"
  | "violet"
  | "orange";

const TONE_STYLE: Record<BadgeTone, { color: string; bg: string; border: string }> = {
  neutral: {
    color: "var(--color-neutral-600)",
    bg: "var(--color-neutral-100)",
    border: "var(--color-neutral-200)",
  },
  brand: {
    color: "var(--color-accent-text)",
    bg: "var(--color-accent-soft)",
    border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
  },
  success: {
    color: "var(--color-success-text)",
    bg: "color-mix(in srgb, var(--color-success-text) 10%, transparent)",
    border: "color-mix(in srgb, var(--color-success-text) 26%, transparent)",
  },
  warning: {
    color: "var(--color-warn-text)",
    bg: "var(--color-warn-bg)",
    border: "var(--color-warn-border)",
  },
  danger: {
    color: "var(--color-danger-text)",
    bg: "var(--color-danger-soft)",
    border: "color-mix(in srgb, var(--color-danger-text) 24%, transparent)",
  },
  info: {
    color: "#0284C7",
    bg: "rgba(2,132,199,0.10)",
    border: "rgba(2,132,199,0.22)",
  },
  purple: {
    color: "#7C3AED",
    bg: "rgba(124,58,237,0.10)",
    border: "rgba(124,58,237,0.22)",
  },
  violet: {
    color: "#6D28D9",
    bg: "rgba(124,58,237,0.10)",
    border: "rgba(124,58,237,0.22)",
  },
  orange: {
    color: "#D97706",
    bg: "rgba(251,191,36,0.12)",
    border: "rgba(251,191,36,0.32)",
  },
};

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  /** 左侧 7px 状态圆点（颜色随 tone 文字色） */
  dot?: boolean;
  testid?: string;
  title?: string;
  className?: string;
  style?: CSSProperties;
  dataAttrs?: Record<string, string | undefined>;
}

export function Badge({
  children,
  tone = "neutral",
  dot = false,
  testid,
  title,
  className,
  style,
  dataAttrs,
}: BadgeProps) {
  const t = TONE_STYLE[tone];
  return (
    <span
      data-testid={testid}
      title={title}
      {...(dataAttrs ?? {})}
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "2px 8px",
        borderRadius: radius.pill,
        backgroundColor: t.bg,
        border: `1px solid ${t.border}`,
        color: t.color,
        fontSize: fontSize.xs,
        fontWeight: 500,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        fontFamily: fontFamily.body,
        ...style,
      }}
    >
      {dot ? (
        <span
          aria-hidden
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            backgroundColor: "currentColor",
            flexShrink: 0,
          }}
        />
      ) : null}
      {children}
    </span>
  );
}
