/**
 * 任务中心共享视觉样式（三个 Tab 统一工具栏 / 卡片 / 按钮规格）。
 * 颜色全部走 CSS 变量，浅色 / 深色主题自动适配。
 */
import type { CSSProperties } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

export const toolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: space.sm,
  padding: space.md,
  borderRadius: radius.lg,
  backgroundColor: "var(--color-surface)",
  border: `1px solid ${neutral[200]}`,
  boxShadow: shadow.sm,
};

export const selectInputStyle: CSSProperties = {
  padding: `6px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
  fontSize: fontSize.sm,
  fontFamily: fontFamily.body,
  cursor: "pointer",
  minWidth: 0,
};

export const primaryLinkStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: `6px ${space.lg}px`,
  borderRadius: radius.md,
  backgroundColor: "var(--color-primary)",
  color: "#FFF",
  fontSize: fontSize.sm,
  fontWeight: 600,
  textDecoration: "none",
  flexShrink: 0,
  fontFamily: fontFamily.body,
};

export const secondaryButtonStyle: CSSProperties = {
  padding: `6px ${space.lg}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[600],
  fontSize: fontSize.sm,
  cursor: "pointer",
  flexShrink: 0,
  fontFamily: fontFamily.body,
};

export const listCardStyle: CSSProperties = {
  padding: space.md,
  borderRadius: radius.md,
  backgroundColor: "var(--color-surface)",
  border: `1px solid ${neutral[200]}`,
  boxShadow: shadow.sm,
  minWidth: 0,
};
