"use client";

/**
 * PrimaryButton：页面级主 CTA 的唯一形态
 * =============================================
 * 背景（视觉优化清单 AES-02）：此前「页面唯一主按钮」在 6 个页面有 2 种圆角、6 档高度。
 * 收敛规格：圆角 10px、高度 36px、12px/600 文字、品牌青底白字。
 * P3-1 起委托给统一 Button 基元（solid→primary / outline→outline），保留原 API。
 */
import type { CSSProperties, ReactNode } from "react";
import { Button } from "./button";

export interface PrimaryButtonProps {
  children: ReactNode;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  type?: "button" | "submit";
  testid?: string;
  /** 次要形态：白底描边（同尺寸，用于「上传」「同步」这类并列动作） */
  variant?: "solid" | "outline";
  /** 占满父容器宽度（表单底部提交按钮） */
  block?: boolean;
  title?: string;
  style?: CSSProperties;
}

export function PrimaryButton({
  children,
  onClick,
  disabled,
  type = "button",
  testid,
  variant = "solid",
  block = false,
  title,
  style,
}: PrimaryButtonProps) {
  return (
    <Button
      variant={variant === "solid" ? "primary" : "outline"}
      size="md"
      onClick={onClick}
      disabled={disabled}
      type={type}
      testid={testid}
      block={block}
      title={title}
      style={{ padding: "0 16px", ...style }}
    >
      {children}
    </Button>
  );
}
