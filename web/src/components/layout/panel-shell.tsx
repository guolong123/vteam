"use client";

/**
 * PanelShell：侧栏外壳（收起 / 展开 / 拖拽调宽三合一）
 * =====================================================================
 * 会话页右栏有 4 种内容（群信息 / 成员信息 / 私聊成员 / 外部用户资料），
 * 外面那条「可以收起、可以拖宽」的边框行为完全一样。抽出外壳后：
 *
 * ```
 * 展开态： [ 面板内容 ][ 分隔条 + ‹收起 ]
 * 收起态： [ ›竖排恢复条 ]
 * ```
 *
 * 子组件用 render-prop 拿到实际宽度（面板内部不自己写死 300）。
 * 面板宽度上限由 `useSidePanel` 按视口比例封顶，窄屏拖不到溢出。
 */
import type { ReactNode } from "react";
import { PanelGutter } from "./panel-gutter";
import { PanelExpandRail } from "./panel-collapse";
import type { SidePanelController } from "@/src/hooks/use-side-panel";
import { useIsMobile } from "@/src/components/auth/BrandPanel";
import { neutral } from "@/src/theme/tokens";

export function PanelShell({
  side,
  controller,
  label,
  testId,
  railHint,
  children,
}: {
  side: "left" | "right";
  controller: SidePanelController;
  /** 分隔条的无障碍名称，如「调整群信息栏宽度」。 */
  label: string;
  testId: string;
  /** 收起态恢复条的竖排文字。 */
  railHint: string;
  children: (width: number) => ReactNode;
}) {
  const isMobile = useIsMobile();
  if (isMobile) {
    // 移动端不渲染收起态竖条（由页面头部按钮打开抽屉）；展开时覆盖式抽屉而非挤压聊天区。
    if (controller.collapsed) return null;
    return (
      <>
        <div
          className="panel-mobile-backdrop"
          aria-hidden
          onClick={controller.collapse}
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 60,
            backgroundColor: "rgba(15,23,42,0.42)",
          }}
        />
        <div
          data-testid={testId}
          className="panel-mobile-sheet"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            ...(side === "right" ? { right: 0 } : { left: 0 }),
            zIndex: 61,
            width: "min(92vw, 380px)",
            display: "flex",
            flexDirection: "column",
            backgroundColor: "var(--color-surface)",
            boxShadow:
              side === "right"
                ? "-10px 0 30px rgba(15,23,42,.2)"
                : "10px 0 30px rgba(15,23,42,.2)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              flexShrink: 0,
              padding: "6px 8px",
              borderBottom: `1px solid ${neutral[100]}`,
            }}
          >
            <button
              type="button"
              data-testid={`${testId}-mobile-close`}
              aria-label="关闭面板"
              onClick={controller.collapse}
              style={{
                padding: "4px 10px",
                borderRadius: 8,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[600],
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              关闭 ✕
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", display: "flex", flexDirection: "column" }}>
            {children(360)}
          </div>
        </div>
      </>
    );
  }
  if (controller.collapsed) {
    return (
      <PanelExpandRail
        side={side}
        label={`展开${railHint}`}
        hint={railHint}
        testId={`${testId}-rail`}
        onExpand={controller.expand}
      />
    );
  }
  return (
    <div data-testid={testId} style={{ display: "flex", minHeight: 0, flexShrink: 0 }}>
      {side === "right" && (
        <PanelGutter
          side="right"
          testId={`${testId}-gutter`}
          label={label}
          width={controller.width}
          onResizeStart={controller.onResizeStart}
          onNudge={controller.nudge}
          onCollapse={controller.collapse}
        />
      )}
      {children(controller.width)}
      {side === "left" && (
        <PanelGutter
          side="left"
          testId={`${testId}-gutter`}
          label={label}
          width={controller.width}
          onResizeStart={controller.onResizeStart}
          onNudge={controller.nudge}
          onCollapse={controller.collapse}
        />
      )}
    </div>
  );
}
