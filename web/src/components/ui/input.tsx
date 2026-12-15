/**
 * Input：统一文本输入基元（P3-1 组件样式收敛）
 * =============================================
 * 视觉样式集中在 globals.css `.ui-input`（34px 高、10px 圆角、统一边框/聚焦环/
 * placeholder 对比度），调用方只保留尺寸/布局相关的 style，不再每处手写边框与配色。
 */
import type { CSSProperties, InputHTMLAttributes } from "react";

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "style"> {
  testid?: string;
  style?: CSSProperties;
}

export function Input({ testid, className, style, ...rest }: InputProps) {
  return (
    <input
      data-testid={testid}
      className={`ui-input${className ? ` ${className}` : ""}`}
      style={style}
      {...rest}
    />
  );
}
