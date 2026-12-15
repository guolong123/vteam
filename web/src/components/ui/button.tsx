"use client";

/**
 * Button：统一按钮基元（P3-1 组件样式收敛）
 * =============================================
 * 收口各页内联手写按钮：统一高度（sm=30 / md=36）、圆角 10px、字号 12px/600、
 * 品牌色语义与 hover/focus/disabled 状态。变体：
 * - primary  品牌青实心，页面主操作
 * - outline  白底描边，并列次要操作
 * - ghost    透明底，低权重操作
 * - danger   危险操作描边红
 * - subtle   品牌青淡底 + 描边，用于「新建/添加」类快捷入口
 *
 * 既有 PrimaryButton 保留原 API 并委托到本组件，保证调用方零改动。
 */
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { neutral, radius, fontSize, fontFamily } from "@/src/theme/tokens";

export type ButtonVariant = "primary" | "outline" | "ghost" | "danger" | "subtle";
export type ButtonSize = "sm" | "md";

const VARIANT_STYLE: Record<ButtonVariant, CSSProperties> = {
  primary: {
    backgroundColor: "var(--color-primary)",
    color: "#FFFFFF",
    border: "1px solid transparent",
  },
  outline: {
    backgroundColor: "var(--color-surface)",
    color: neutral[700],
    border: `1px solid ${neutral[200]}`,
  },
  ghost: {
    backgroundColor: "transparent",
    color: neutral[600],
    border: "1px solid transparent",
  },
  danger: {
    backgroundColor: "var(--color-surface)",
    color: "var(--color-danger-text)",
    border: "1px solid color-mix(in srgb, var(--color-danger-text) 26%, transparent)",
  },
  subtle: {
    backgroundColor: "var(--color-accent-soft)",
    color: "var(--color-accent-text)",
    border: "1px solid color-mix(in srgb, var(--color-primary) 24%, transparent)",
  },
};

const SIZE_STYLE: Record<ButtonSize, CSSProperties> = {
  sm: { height: 30, padding: "0 10px", fontSize: fontSize.sm },
  md: { height: 36, padding: "0 14px", fontSize: fontSize.sm },
};

export interface ButtonProps {
  children: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  type?: "button" | "submit";
  testid?: string;
  title?: string;
  icon?: ReactNode;
  block?: boolean;
  className?: string;
  style?: CSSProperties;
  dataAttrs?: Record<string, string | undefined>;
}

export function Button({
  children,
  variant = "outline",
  size = "md",
  onClick,
  disabled = false,
  type = "button",
  testid,
  title,
  icon,
  block = false,
  className,
  style,
  dataAttrs,
}: ButtonProps) {
  return (
    <button
      type={type}
      data-testid={testid}
      data-variant={variant}
      {...(dataAttrs ?? {})}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`ui-btn${className ? ` ${className}` : ""}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        width: block ? "100%" : undefined,
        borderRadius: radius.md,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        fontFamily: fontFamily.body,
        ...VARIANT_STYLE[variant],
        ...SIZE_STYLE[size],
        ...style,
      }}
    >
      {icon ? <span aria-hidden style={{ display: "inline-flex", alignItems: "center" }}>{icon}</span> : null}
      {children}
    </button>
  );
}
