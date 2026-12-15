"use client";

/**
 * SystemSidebar：/system 二级持久侧边栏（trigger-unification Todo 15）
 * =============================================================
 * 与 NavDock 同设计家族、 mutually 独立的组件：
 * - Dock 是 floating 56→248px hover rail（position:absolute）；本侧栏是常驻 208px
 *   in-page 左侧栏，随 /system/layout.tsx 文档流排布。
 * - 视觉层级：全局 Dock 是主导航；本侧栏是页内二级导航，刻意弱化（透明底、
 *   更窄宽度、默认次级灰、更轻的选中态），避免与 Dock 形成双主导航的竞争。
 * - 激活项由 usePathname() 真实路由派生（pathname === href 或以 href + "/" 开头）。
 * - 窄屏（<=1023px）：侧栏变为顶部横向可滚动 pill 行，内容区不被挤压。
 * - 铁律（T15）：无 fixed / 100vh / 100vw；宽度 184px 精确值 + flex 布局。
 */
import { usePathname, useRouter } from "next/navigation";
import type { CSSProperties } from "react";
import { neutral, border, space, radius, fontSize, fontFamily } from "@/src/theme/tokens";
import { Icon } from "@/src/components/ui/icon";
import { SYSTEM_NAV_ITEMS, type SystemNavItem } from "@/src/lib/system-nav";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 导航高亮青蓝（与 nav-dock.tsx NAV_ACTIVE 一致） */
const NAV_ACTIVE = "var(--color-primary)";
/** 高亮深一档，用于选中文字（与 nav-dock.tsx NAV_ACTIVE_DEEP 一致） */
const NAV_ACTIVE_DEEP = "var(--color-accent-text)";

/** /system 左侧栏宽度（精确 184px；弱化后的二级导航宽度） */
export const SYSTEM_SIDEBAR_WIDTH = 184;

/** 窄屏断点：低于 1024px 侧栏收起为顶部横向 pill 行 */
const COLLAPSE_MAX = 1023;

export type { SystemNavItem };

/** 由 pathname 派生激活项 key（未知/无子段路径返回 ""，即无激活项） */
export function systemActiveKey(pathname: string): string {
  const hit = SYSTEM_NAV_ITEMS.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  return hit ? hit.key : "";
}

/** 由 pathname 派生当前子项 label（/system 本体或未知子段返回 null） */
export function systemCrumbLabel(pathname: string): string | null {
  const hit = SYSTEM_NAV_ITEMS.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  return hit ? hit.label : null;
}

const sidebarCss = `
.sysnav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sysnav-item {
  position: relative;
  display: flex; align-items: center; gap: ${space.sm + 1}px;
  min-height: 34px;
  padding: ${space.sm - 2}px ${space.sm + 1}px;
  border: none; border-radius: ${radius.sm}px; background: transparent;
  color: ${neutral[500]}; font-size: ${fontSize.sm}px; text-align: left;
  cursor: pointer; font-family: ${fontFamily.body};
  transition: background-color .15s ease, color .15s ease;
}
.sysnav-item:hover { background: rgba(15,23,42,.04); color: ${neutral[800]}; }
.sysnav-item[data-active="true"] { background: color-mix(in srgb, var(--color-primary) 8%, transparent); color: ${NAV_ACTIVE_DEEP}; font-weight: 500; }
.sysnav-item[data-active="true"]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 2px;
  height: 14px;
  border-radius: ${radius.pill}px;
  background: color-mix(in srgb, var(--color-primary) 70%, transparent);
}
.sysnav-item-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex-shrink: 0; opacity: .7; }
.sysnav-item:hover .sysnav-item-icon { opacity: .9; }
.sysnav-item[data-active="true"] .sysnav-item-icon { opacity: 1; }
.sysnav-item[data-active="true"] .sysnav-item-icon svg { stroke-width: 1.9; }
.dark .sysnav-item:hover { background: rgba(255,255,255,.05); }
.sysnav-scroll {
  scrollbar-width: none;
}
.sysnav-scroll::-webkit-scrollbar { display: none; }
@media (max-width: ${COLLAPSE_MAX}px) {
  .sysnav-host {
    width: 100% !important;
    flex-shrink: 0;
    border-right: none !important;
    border-bottom: 1px solid ${border};
    padding: ${space.sm}px ${space.md}px !important;
  }
  .sysnav {
    flex-direction: row !important;
    overflow-x: auto;
    gap: ${space.sm}px !important;
  }
  .sysnav-item {
    white-space: nowrap;
    flex-shrink: 0;
  }
  .sysnav-item[data-active="true"]::before {
    left: 50%;
    top: auto;
    bottom: 0;
    transform: translateX(-50%);
    width: 18px;
    height: 3px;
  }
  .sysnav-label { display: none !important; }
}
`;

export interface SystemSidebarProps {
  /** 受控激活 key（缺省由 usePathname() 派生；测试可显式传入） */
  activeKey?: string;
  /** 点击导航项后的额外回调（路由跳转内置） */
  onNavigate?: (item: SystemNavItem) => void;
  style?: CSSProperties;
  className?: string;
}

export function SystemSidebar({ activeKey, onNavigate, style, className }: SystemSidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const active = activeKey ?? systemActiveKey(pathname ?? "");

  const goto = (item: SystemNavItem) => {
    if (pathname !== item.href) router.push(item.href);
    onNavigate?.(item);
  };

  return (
    <>
      <style>{sidebarCss}</style>
      <aside
        data-testid="system-sidebar"
        aria-label="系统管理二级导航"
        className={`sysnav-host${className ? ` ${className}` : ""}`}
        style={{
          width: SYSTEM_SIDEBAR_WIDTH,
          flexShrink: 0,
          backgroundColor: "transparent",
          borderRight: `1px solid color-mix(in srgb, ${border} 75%, transparent)`,
          padding: `${space.lg}px ${space.md}px`,
          display: "flex",
          flexDirection: "column",
          gap: space.sm,
          overflowY: "auto",
          ...baseFont,
          ...style,
        }}
      >
        <div
          data-testid="system-sidebar-label"
          className="sysnav-label"
          style={{
            fontSize: fontSize.xs,
            fontWeight: 500,
            color: neutral[500],
            letterSpacing: ".04em",
            padding: `0 ${space.sm + 1}px`,
          }}
        >
          系统管理
        </div>
        <nav aria-label="系统管理" className="sysnav sysnav-scroll" style={{ display: "flex" }}>
          {SYSTEM_NAV_ITEMS.map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid="system-sidebar-item"
              data-nav={item.key}
              data-active={item.key === active ? "true" : "false"}
              aria-current={item.key === active ? "page" : undefined}
              className="sysnav-item"
              onClick={() => goto(item)}
            >
              <span className="sysnav-item-icon" aria-hidden>
                <Icon name={item.icon} size={16} />
              </span>
              {item.label}
            </button>
          ))}
        </nav>
      </aside>
    </>
  );
}
