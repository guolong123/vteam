"use client";

/**
 * 团队 / 任务右栏面板通用视觉基元
 * =============================================================
 * 与成员信息面板（GroupMemberContextPanel）保持一致的设计语言：
 * - 线性内联 SVG 图标（currentColor，不引入额外依赖）
 * - 分区标题：图标 + 加粗小标题 + 弱化说明
 * - 灰底分组容器 + 白色信息卡：弱化标签、加重数值，建立主次层级
 * - 顶部/子级 Tab 使用胶囊式选中态
 */
import type { CSSProperties, ReactNode } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

export type PanelIconName =
  | "chat"
  | "server"
  | "cpu"
  | "gauge"
  | "percent"
  | "layers"
  | "message"
  | "user"
  | "users"
  | "bot"
  | "database"
  | "arrowDown"
  | "arrowUp"
  | "sparkles"
  | "save"
  | "dollar"
  | "calendar"
  | "clock"
  | "refresh"
  | "folder"
  | "id"
  | "activity"
  | "compress"
  | "models"
  | "overview"
  | "channel"
  | "memory"
  | "stats"
  | "task"
  | "settings"
  | "link"
  | "bell"
  | "plus"
  | "search"
  | "edit"
  | "star"
  | "trash"
  | "close"
  | "info"
  | "chevronRight"
  | "chevronDown"
  | "file"
  | "alert"
  | "zap"
  | "shield";

/** 右栏面板轻量线性图标（24 网格，跟随 currentColor，aria-hidden）。 */
export function PanelIcon({
  name,
  size = 14,
}: {
  name: PanelIconName;
  size?: number;
}) {
  const paths: Record<PanelIconName, ReactNode> = {
    chat: (
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    ),
    server: (
      <>
        <rect x="3" y="4" width="18" height="6" rx="2" />
        <rect x="3" y="14" width="18" height="6" rx="2" />
        <path d="M7 7h.01M7 17h.01" />
      </>
    ),
    cpu: (
      <>
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
      </>
    ),
    gauge: (
      <>
        <path d="M12 14l4-4" />
        <path d="M3.34 19a10 10 0 1 1 17.32 0" />
      </>
    ),
    percent: (
      <>
        <path d="M19 5 5 19" />
        <circle cx="6.5" cy="6.5" r="2.5" />
        <circle cx="17.5" cy="17.5" r="2.5" />
      </>
    ),
    layers: (
      <>
        <polygon points="12 2 2 7 12 12 22 7 12 2" />
        <polyline points="2 17 12 22 22 17" />
        <polyline points="2 12 12 17 22 12" />
      </>
    ),
    message: (
      <>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        <path d="M8 9h8M8 13h5" />
      </>
    ),
    user: (
      <>
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3.2" />
        <path d="M3.5 19.5c0-3 2.4-5.5 5.5-5.5s5.5 2.5 5.5 5.5" />
        <path d="M16 11.2a2.6 2.6 0 1 0 0-5.2" />
        <path d="M17 14.6c2.1.5 3.5 2.3 3.5 4.6" />
      </>
    ),
    bot: (
      <>
        <rect x="4" y="8" width="16" height="12" rx="2" />
        <path d="M12 4v4M8 2h8" />
        <circle cx="9" cy="14" r="1" />
        <circle cx="15" cy="14" r="1" />
      </>
    ),
    database: (
      <>
        <ellipse cx="12" cy="5" rx="9" ry="3" />
        <path d="M3 5v6c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
        <path d="M3 11v6c0 1.66 4.03 3 9 3s9-1.34 9-3v-6" />
      </>
    ),
    arrowDown: <path d="M12 5v14M19 12l-7 7-7-7" />,
    arrowUp: <path d="M12 19V5M5 12l7-7 7 7" />,
    sparkles: (
      <>
        <path d="m12 3-1.9 5.1L5 10l5.1 1.9L12 17l1.9-5.1L19 10l-5.1-1.9z" />
        <path d="M5 3v4M3 5h4M19 17v4M17 19h4" />
      </>
    ),
    save: (
      <>
        <path d="M19 21H5a2 2 0 0 1-2-2v-5l3-7h12l3 7v5a2 2 0 0 1-2 2z" />
        <circle cx="12" cy="15" r="2" />
      </>
    ),
    dollar: (
      <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    ),
    calendar: (
      <>
        <rect x="3" y="4" width="18" height="18" rx="2" />
        <path d="M16 2v4M8 2v4M3 10h18" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    refresh: (
      <>
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <path d="M21 3v6h-6" />
      </>
    ),
    folder: (
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    ),
    id: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <circle cx="8" cy="11" r="2" />
        <path d="M5.5 16c.5-1.4 1.5-2 2.5-2s2 .6 2.5 2M13 10h5M13 14h4" />
      </>
    ),
    activity: <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
    compress: (
      <>
        <path d="M8 3v3a2 2 0 0 1-2 2H3" />
        <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
        <path d="M3 16h3a2 2 0 0 1 2 2v3" />
        <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
      </>
    ),
    models: (
      <>
        <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z" />
        <path d="M12 12 20 7.5M12 12v9M12 12 4 7.5" />
      </>
    ),
    overview: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </>
    ),
    channel: (
      <>
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </>
    ),
    memory: <path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4-7 4V4.5a1 1 0 0 1 1-1z" />,
    stats: (
      <>
        <path d="M3 3v18h18" />
        <path d="M18 17V9" />
        <path d="M13 17V5" />
        <path d="M8 17v-3" />
      </>
    ),
    task: (
      <>
        <rect x="4" y="4" width="16" height="16" rx="3" />
        <path d="m8.5 12 2.5 2.5 4.5-5" />
      </>
    ),
    settings: (
      <>
        <path d="M4 6h9M17 6h3" />
        <circle cx="15" cy="6" r="2" />
        <path d="M4 12h3M11 12h9" />
        <circle cx="9" cy="12" r="2" />
        <path d="M4 18h9M17 18h3" />
        <circle cx="15" cy="18" r="2" />
      </>
    ),
    link: (
      <>
        <path d="M10 13a4 4 0 0 0 5.66 0l2.34-2.34a4 4 0 0 0-5.66-5.66L11 6.34" />
        <path d="M14 11a4 4 0 0 0-5.66 0L6 13.34a4 4 0 0 0 5.66 5.66L13 17.66" />
      </>
    ),
    bell: (
      <>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
        <path d="M10 21h4" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
    edit: (
      <>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
      </>
    ),
    star: (
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    ),
    trash: (
      <>
        <path d="M3 6h18" />
        <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6M14 11v6" />
      </>
    ),
    close: <path d="M18 6 6 18M6 6l12 12" />,
    info: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5M12 8h.01" />
      </>
    ),
    chevronRight: <path d="m9 18 6-6-6-6" />,
    chevronDown: <path d="m6 9 6 6 6-6" />,
    file: (
      <>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <path d="M14 2v6h6M8 13h8M8 17h5" />
      </>
    ),
    alert: (
      <>
        <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
        <path d="M12 9v4M12 17h.01" />
      </>
    ),
    zap: <path d="M13 2 3 14h8l-1 8 11-13h-8z" />,
    shield: (
      <>
        <path d="M12 3 5 6v5.5c0 4.2 2.8 7.6 7 9.5 4.2-1.9 7-5.3 7-9.5V6z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {paths[name]}
    </svg>
  );
}

/** 分区标题：与成员信息面板同款（小图标 + 加粗标题 + 可选弱化提示/右侧操作）。 */
export function PanelSectionHeader({
  icon,
  title,
  hint,
  action,
  style,
}: {
  icon?: PanelIconName;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        minWidth: 0,
        ...style,
      }}
    >
      {icon ? (
        <span style={{ display: "inline-flex", color: neutral[500] }}>
          <PanelIcon name={icon} size={14} />
        </span>
      ) : null}
      <span
        style={{
          fontSize: fontSize.xs,
          fontWeight: 700,
          color: neutral[700],
          lineHeight: 1.4,
        }}
      >
        {title}
      </span>
      {hint ? (
        <span
          style={{
            fontSize: 11,
            color: neutral[500],
            lineHeight: 1.4,
            minWidth: 0,
          }}
        >
          {hint}
        </span>
      ) : null}
      {action ? (
        <span style={{ marginLeft: "auto", flexShrink: 0 }}>{action}</span>
      ) : null}
    </div>
  );
}

/** 白色信息卡（与成员面板指标卡同款圆角/边框/内边距）。 */
export function PanelCard({
  children,
  style,
  testid,
}: {
  children: ReactNode;
  style?: CSSProperties;
  testid?: string;
}) {
  return (
    <div
      data-testid={testid}
      style={{
        minWidth: 0,
        padding: "7px 9px",
        borderRadius: radius.md,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/** 灰底分组容器：把若干白色卡片收在一起，形成清晰层级。 */
export function PanelGroup({
  children,
  style,
  testid,
}: {
  children: ReactNode;
  style?: CSSProperties;
  testid?: string;
}) {
  return (
    <div
      data-testid={testid}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: space.sm,
        borderRadius: radius.lg,
        backgroundColor: neutral[50],
        border: `1px solid ${neutral[100]}`,
        minWidth: 0,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/** 标签 + 数值信息卡（图标标签弱化、数值加重）。 */
export function PanelMetricCard({
  label,
  value,
  icon,
  accent,
  testid,
  style,
}: {
  label: ReactNode;
  value: ReactNode;
  icon?: PanelIconName;
  accent?: string;
  testid?: string;
  style?: CSSProperties;
}) {
  return (
    <PanelCard style={style} testid={testid}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          fontSize: 10.5,
          color: neutral[500],
          lineHeight: 1.3,
          minWidth: 0,
        }}
      >
        {icon ? (
          <span
            style={{
              display: "inline-flex",
              color: accent ?? neutral[500],
            }}
          >
            <PanelIcon name={icon} size={11} />
          </span>
        ) : null}
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </span>
      </div>
      <div
        style={{
          marginTop: 2,
          fontSize: 12,
          fontWeight: 600,
          color: neutral[700],
          lineHeight: 1.45,
          wordBreak: "break-all",
        }}
      >
        {value}
      </div>
    </PanelCard>
  );
}

/** 顶部 / 子级 Tab 胶囊样式（与左列会话筛选分段控件一致）。 */
export function panelTabStyle(active: boolean): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    padding: `${space.sm}px ${space.md}px`,
    borderRadius: radius.md,
    border: `1px solid ${active ? neutral[200] : "transparent"}`,
    backgroundColor: active ? "var(--color-surface)" : "transparent",
    color: active ? "var(--color-accent-text)" : neutral[500],
    fontSize: fontSize.sm,
    fontWeight: active ? 600 : 500,
    cursor: "pointer",
    fontFamily: fontFamily.body,
    whiteSpace: "nowrap",
    flexShrink: 0,
    boxShadow: active ? shadow.sm : undefined,
  };
}

/** Tab 栏容器（浅灰底、圆角分段）。 */
export const panelTabBarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: `${space.xs + 1}px ${space.md}px`,
  backgroundColor: neutral[50],
  borderBottom: `1px solid ${neutral[200]}`,
  flexShrink: 0,
  overflowX: "auto",
};
