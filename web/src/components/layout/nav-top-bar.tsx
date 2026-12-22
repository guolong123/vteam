"use client";

/**
 * NavTopBar：浅色顶栏（面包屑 + 居中 Cmd+K 触发框 + 右用户头像）
 *
 * 从 docs/agent-platform/prototypes/_shared/nav.tsx 原样迁移。
 * 结构 / 样式 / data-testid 与原型一致；token 引用统一走 src/theme/tokens.ts。
 * 处于文档流（非浮层），height 60 固定。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";
import { Icon } from "@/src/components/ui/icon";

/**
 * 顶栏固定高度（文档流内高度）。
 * AppShell 内容区从该高度之下开始；`position: fixed` 的抽屉/浮层要用它做 top 避让，
 * 避免各处散落 `60` 魔数（改顶栏高度时一处生效）。
 */
export const NAV_TOPBAR_HEIGHT = 60;

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 窄屏（<768px）顶栏降级：隐藏副标题 / 命令搜索 / 用户信息与次要按钮，仅保留标题与退出。 */
const topbarResponsiveCss = `
@media (max-width: 767px) {
  .navtopbar { gap: 8px !important; padding: 0 12px !important; }
  .navtopbar-title-sub { display: none !important; }
  .navtopbar-cmdk { display: none !important; }
  .navtopbar-usermeta { display: none !important; }
  .navtopbar-mobile-hide { display: none !important; }
  .navtopbar-logout-text { display: none !important; }
}
`;

/** 面包屑条目：纯文本，或带 href 的可点击上级层。 */
export type BreadcrumbItem = string | { label: string; href?: string };

export interface NavTopBarProps {
  /** 面包屑路径（按序用 › 连接）；提供时替代 title/subtitle 展示 */
  breadcrumb?: BreadcrumbItem[];
  /** 无 breadcrumb 时的左侧标题 */
  title?: string;
  /** 无 breadcrumb 时的左侧副标题 */
  subtitle?: string;
  userName?: string;
  userRole?: string;
  /** 点击 Cmd+K 触发框回调（打开命令面板） */
  onCmdKClick?: () => void;
  /** 右侧用户头像后扩展插槽 */
  children?: ReactNode;
  style?: CSSProperties;
  className?: string;
}

export function NavTopBar({
  breadcrumb,
  title = "任务看板",
  subtitle,
  userName = "运营者",
  userRole = "项目管理员",
  onCmdKClick,
  children,
  style,
  className,
}: NavTopBarProps) {
  const hasBreadcrumb = !!breadcrumb && breadcrumb.length > 0;
  const initials = userName.slice(0, 1);
  const [isMac, setIsMac] = useState(false);
  useEffect(() => {
    setIsMac(/Mac|iPhone|iPad/.test(navigator.platform || ""));
  }, []);
  const shortcutLabel = isMac ? "⌘K" : "Ctrl K";
  return (
    <header
      data-testid="topbar"
      className={`navtopbar${className ? ` ${className}` : ""}`}
      style={{
        height: NAV_TOPBAR_HEIGHT,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.xl,
        padding: `0 ${space.xl}px`,
        backgroundColor: "var(--color-surface)",
        borderBottom: `1px solid ${neutral[200]}`,
        ...baseFont,
        ...style,
      }}
    >
      <style>{topbarResponsiveCss}</style>
      {/* 左侧：面包屑 或 标题 */}
      {hasBreadcrumb ? (
        <nav
          data-testid="top-breadcrumb"
          aria-label="面包屑"
          style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}
        >
          {breadcrumb.map((crumb, i) => {
            const isLast = i === breadcrumb.length - 1;
            const c = typeof crumb === "string" ? { label: crumb } : crumb;
            const crumbStyle: CSSProperties = {
              fontSize: fontSize.md,
              fontWeight: isLast ? 600 : 500,
              color: isLast ? neutral[900] : neutral[500],
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              textDecoration: "none",
              fontFamily: fontFamily.body,
            };
            return (
              <span
                key={i}
                style={{ display: "inline-flex", alignItems: "center", gap: space.sm, minWidth: 0 }}
              >
                {i > 0 && (
                  <span aria-hidden style={{ color: neutral[300], fontSize: fontSize.lg, lineHeight: 1 }}>
                    ›
                  </span>
                )}
                {!isLast && c.href ? (
                  <Link href={c.href} style={crumbStyle}>
                    {c.label}
                  </Link>
                ) : (
                  <span style={crumbStyle} aria-current={isLast ? "page" : undefined}>
                    {c.label}
                  </span>
                )}
              </span>
            );
          })}
        </nav>
      ) : (
        <div data-testid="top-title" style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              fontFamily: fontFamily.display,
              lineHeight: 1.3,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {title}
          </div>
          {subtitle && (
            <div className="navtopbar-title-sub" style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 1 }}>{subtitle}</div>
          )}
        </div>
      )}

      {/* 中部：Cmd+K 触发框 */}
      <button
        type="button"
        data-testid="cmdk-trigger"
        aria-label={`打开命令面板（${shortcutLabel}）`}
        onClick={onCmdKClick}
        className="navtopbar-cmdk"
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          width: 280,
          padding: `${space.sm}px ${space.md}px`,
          borderRadius: radius.md,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[200]}`,
          cursor: "pointer",
          fontFamily: fontFamily.body,
          boxShadow: shadow.sm,
        }}
      >
        <Icon name="search" size={15} style={{ color: neutral[500] }} />
        <span
          style={{
            flex: 1,
            textAlign: "left",
            fontSize: fontSize.md,
            color: neutral[500],
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          输入命令或页面名…
        </span>
        <span
           aria-hidden
           style={{
             fontSize: fontSize.xs,
             fontWeight: 600,
             color: neutral[500],
             backgroundColor: "var(--color-surface)",
             border: `1px solid ${neutral[200]}`,
             padding: "1px 6px",
             borderRadius: radius.sm,
           }}
         >
           {shortcutLabel}
         </span>
      </button>

      {/* 右侧：用户信息 + 头像 + children 插槽 */}
      <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
        <div className="navtopbar-usermeta" style={{ textAlign: "right" }}>
          <div style={{ fontSize: fontSize.md, color: neutral[700], fontWeight: 500 }}>{userName}</div>
          <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>{userRole}</div>
        </div>
        <span
          style={{
            width: 34,
            height: 34,
            borderRadius: "50%",
            backgroundColor: "#0F172A",
            color: "#FFFFFF",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: fontSize.md,
            fontWeight: 600,
            userSelect: "none",
          }}
        >
          {initials}
        </span>
        {children}
      </div>
    </header>
  );
}