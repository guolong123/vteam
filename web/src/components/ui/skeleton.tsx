/**
 * Skeleton：加载占位骨架块（脉冲动画定义在 app/globals.css 的 vteam-skeleton-pulse）。
 *
 * 用于列表/消息区加载态，替代纯文字「加载中…」，降低切换页面时的布局跳动。
 */
import type { CSSProperties } from "react";

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  radius?: number | string;
  style?: CSSProperties;
  testid?: string;
}

export function Skeleton({
  width = "100%",
  height = 14,
  radius = 6,
  style,
  testid = "skeleton",
}: SkeletonProps) {
  return (
    <span
      aria-hidden
      data-testid={testid}
      className="vteam-skeleton"
      style={{
        display: "block",
        width,
        height,
        borderRadius: radius,
        backgroundColor: "var(--color-neutral-100)",
        animation: "vteam-skeleton-pulse 1.4s ease-in-out infinite",
        flexShrink: 0,
        ...style,
      }}
    />
  );
}

/** 简单的一行占位（无头像）：宽 40% 标签 + 宽 100% 副文，用于紧凑列表。 */
export function SkeletonLine({ style }: { style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, ...style }}>
      <Skeleton width="46%" height={12} />
      <Skeleton width="78%" height={10} />
    </div>
  );
}
