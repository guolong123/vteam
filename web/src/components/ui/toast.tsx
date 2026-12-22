/**
 * Toast：右下角浮动轻提示（成功 / 错误）。
 *
 * 统一工作空间等页面的浮动反馈样式；data-testid 由调用方传入以兼容既有断言。
 */
import type { CSSProperties } from "react";
import {
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

export interface ToastProps {
  kind: "success" | "error";
  text: string;
  testid?: string;
  style?: CSSProperties;
}

export function Toast({ kind, text, testid, style }: ToastProps) {
  return (
    <div
      data-testid={testid ?? (kind === "success" ? "toast-notice" : "toast-error")}
      role={kind === "error" ? "alert" : "status"}
      style={{
        position: "fixed",
        right: space.xl,
        bottom: space.xl,
        zIndex: 60,
        maxWidth: 360,
        padding: `${space.sm}px ${space.lg}px`,
        borderRadius: radius.md,
        backgroundColor: kind === "success" ? "#0F766E" : "#B91C1C",
        color: "#FFFFFF",
        fontSize: fontSize.md,
        fontWeight: 500,
        boxShadow: shadow.md,
        fontFamily: fontFamily.body,
        ...style,
      }}
    >
      {kind === "success" ? "✓ " : "✕ "}
      {text}
    </div>
  );
}
