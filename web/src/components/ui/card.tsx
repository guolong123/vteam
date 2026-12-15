/**
 * Card：统一卡片容器基元（P3-1 组件样式收敛）
 * =============================================
 * 统一 surface 底 + 1px 边框 + radius.lg(14) + shadow.sm；interactive 提供 hover
 * 边框/阴影抬升（列表卡片、可选卡片）。页面仅通过 style 覆盖布局相关属性。
 */
import type { CSSProperties, ReactNode } from "react";
import { neutral, radius, space, shadow } from "@/src/theme/tokens";

export interface CardProps {
  children: ReactNode;
  padding?: number | string;
  interactive?: boolean;
  testid?: string;
  className?: string;
  style?: CSSProperties;
  dataAttrs?: Record<string, string | undefined>;
}

export function Card({
  children,
  padding = space.lg,
  interactive = false,
  testid,
  className,
  style,
  dataAttrs,
}: CardProps) {
  return (
    <div
      data-testid={testid}
      {...(dataAttrs ?? {})}
      className={`ui-card${interactive ? " ui-card-interactive" : ""}${className ? ` ${className}` : ""}`}
      style={{
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.lg,
        boxShadow: shadow.sm,
        padding,
        ...style,
      }}
    >
      {children}
    </div>
  );
}
