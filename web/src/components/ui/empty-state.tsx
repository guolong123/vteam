/**
 * EmptyState：空状态占位（图标 + 标题 + 描述 + 可选操作）
 *
 * 从 docs/agent-platform/prototypes/_shared/components.tsx 迁移并统一视觉：
 * - 图标容器改为品牌色低饱和底 + 细边，不再用虚线大方框 + Unicode 占位字符；
 * - 默认图标使用统一线性 SVG（Icon inbox），调用方可传 SVG/字符图标；
 * - 标题/描述收敛最大宽度与行高，说明文字保持可读的次级灰（neutral[500]）。
 */
import type { CSSProperties, ReactNode } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";
import { Icon } from "./icon";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

export interface EmptyStateProps {
  title?: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  testid?: string;
  style?: CSSProperties;
  className?: string;
}

export function EmptyState({
  title = "暂无数据",
  description = "当前还没有内容，稍后再来看看。",
  icon,
  action,
  testid,
  style,
  className,
}: EmptyStateProps) {
  return (
    <div
      data-testid={testid ?? "empty-state"}
      className={className}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: space.md,
        padding: `${space.xxl + space.sm}px ${space.xl}px`,
        textAlign: "center",
        ...baseFont,
        ...style,
      }}
    >
      <div
        aria-hidden
        style={{
          width: 56,
          height: 56,
          borderRadius: radius.lg,
          backgroundColor:
            "color-mix(in srgb, var(--color-primary) 7%, var(--color-surface))",
          border:
            "1px solid color-mix(in srgb, var(--color-primary) 16%, transparent)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 24,
          color: "var(--color-accent-text)",
        }}
      >
        {icon ?? <Icon name="inbox" size={24} strokeWidth={1.5} />}
      </div>
      <div style={{ maxWidth: 420 }}>
        <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[800] }}>
          {title}
        </div>
        <div
          style={{
            fontSize: fontSize.md,
            color: neutral[500],
            marginTop: space.xs,
            lineHeight: 1.65,
          }}
        >
          {description}
        </div>
      </div>
      {action}
    </div>
  );
}
