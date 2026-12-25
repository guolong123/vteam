/**
 * NavDock：左侧 Dock 悬浮导航条（毛玻璃胶囊，hover 展开 56→248px）
 *
 * 从 docs/agent-platform/prototypes/_shared/nav.tsx 原样迁移（rail 优先）。
 * 结构 / 样式 / data-testid 与原型一致；token 引用统一走 src/theme/tokens.ts。
 * 导航项（teams / chat / agents / workers / monitor / models / git-repos / skills / plugins / integrations / stats / workspaces / system），
 * 团队为全局入口与登录后默认工作台（/teams，Task 14）；建任务/产出物归属团队上下文
 * （/tasks/new?teamId=、/docs?teamId=），无独立 Dock 图标。
 * users / roles / memories 收敛进「系统管理」（system，/system）；子导航在 /system 页内呈现。
 * 对齐 06 篇 Dock 导航与 Cmd+K 命令面板「导航」组——该组由 NAV_ITEMS **单源派生**
 * （见 cmdk-panel.tsx DEFAULT_CMDK_NAV_ITEMS），增删导航项无需两处同步。
 *
 * 铁律（T15）：浮层 position: absolute 相对宿主容器（宿主需 position: relative）。
 */
import { Fragment, useState, type CSSProperties, type ReactNode } from "react";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";
import { Icon, type IconName } from "@/src/components/ui/icon";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ------------------------------ 导航语义常量 ------------------------------ */
/** 导航高亮青蓝（与 styles.roles.product.color 一致） */
const NAV_ACTIVE = "var(--color-primary)";
/** 高亮深一档（用于文字 / 选中态底色） */
const NAV_ACTIVE_DEEP = "var(--color-accent-text)";

/** Dock 收起 / 展开宽度（56→248px） */
const RAIL_W = 56;
const RAIL_OPEN_W = 248;
const PANEL_W = RAIL_OPEN_W - RAIL_W;

/** Dock 导航项（图标与 Cmd+K 命令面板「导航」组一一对应） */
export interface NavItem {
  key: string;
  label: string;
  icon: IconName;
  /** 导航分组（展开态分组标题 + 收起态分组分隔线） */
  group?: string;
}

/** 导航项：按「协作 / 资源 / 运维 / 管理」分组，高频协作入口在前，低频配置入口在后。 */
export const NAV_ITEMS: NavItem[] = [
  { key: "teams", label: "团队与成员", icon: "teams", group: "协作" },
  { key: "tasks", label: "任务中心", icon: "tasks", group: "协作" },
  { key: "chat", label: "会话", icon: "chat", group: "协作" },
  { key: "notifications", label: "通知中心", icon: "inbox", group: "协作" },
  { key: "agents", label: "Agent 管理", icon: "agents", group: "资源" },
  { key: "models", label: "模型管理", icon: "models", group: "资源" },
  { key: "git-repos", label: "仓库管理", icon: "git-repos", group: "资源" },
  { key: "skills", label: "技能与工具", icon: "skills", group: "资源" },
  { key: "plugins", label: "插件管理", icon: "plugins", group: "资源" },
  { key: "integrations", label: "集成渠道", icon: "integrations", group: "资源" },
  { key: "workers", label: "Worker 节点", icon: "workers", group: "运维" },
  { key: "monitor", label: "运行监控", icon: "monitor", group: "运维" },
  // 统计看板：跨团队经营数据（管理员视角）。放在「系统管理」之前——它是日常运营
  // 要看的东西，不是配置项。
  { key: "stats", label: "统计看板", icon: "stats", group: "运维" },
  { key: "workspaces", label: "工作空间", icon: "workspaces", group: "管理" },
  { key: "system", label: "系统管理", icon: "system", group: "管理" },
];

/* ------------------------------ scoped 动画与样式 ------------------------------ */
/** 共享 keyframes：navshared 前缀避免污染其他原型 */
const navAnimStyle = `
  @keyframes navshared-blink { 0%,100%{opacity:1} 50%{opacity:0} }
  @keyframes navshared-pop { from{opacity:0; transform:translateY(8px) scale(.985)} to{opacity:1; transform:none} }
  @keyframes navshared-fade { from{opacity:0} to{opacity:1} }
`;

export interface NavDockProps {
  /** 当前激活导航 key（对应 NAV_ITEMS.key），命中项高亮 */
  activeKey?: string;
  /** 展开面板中的项目名 */
  projectName?: string;
  /** 导航项（默认 NAV_ITEMS；调用方可按权限过滤后传入，ISSUE-005） */
  items?: NavItem[];
  /** 点击导航项回调（key 为导航项 key） */
  onNavClick?: (key: string) => void;
  /** 面板内底部扩展插槽（如成员列表 / 在线状态） */
  children?: ReactNode;
  style?: CSSProperties;
  className?: string;
}

const dockCss = navAnimStyle + `
.navdock-dock {
  position: absolute;
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  width: ${RAIL_W}px;
  display: flex;
  align-items: stretch;
  /* 触边安全网：不超高宿主 100% 减上下安全边距，小圆角长方形永不被容器裁剪 */
  max-height: calc(100% - ${space.xxl}px);
  /* 收起态内容高度基线（7 图标 ≈360px），min() 保证小视口不超 max-height（CSS2.1 §10.7 冲突时 max 失效） */
  min-height: min(360px, calc(100% - 32px));
  border-radius: ${radius.lg}px;
  background: rgba(255,255,255,.72);
  border: 1px solid rgba(15,23,42,.08);
  backdrop-filter: blur(14px) saturate(1.4);
  -webkit-backdrop-filter: blur(14px) saturate(1.4);
  box-shadow: ${shadow.md};
  z-index: 50;
  overflow: hidden;
  transition: width .28s cubic-bezier(.22,1,.36,1), min-height .28s cubic-bezier(.22,1,.36,1), box-shadow .28s ease;
}
.navdock-dock:hover,
.navdock-dock:focus-within,
.navdock-dock[data-pinned="true"] {
  width: ${RAIL_OPEN_W}px;
  /* 展开态 440，小视口自动取 calc(100% - 32px)，min-height 永不超 max-height 封顶 */
  min-height: min(440px, calc(100% - 32px));
  box-shadow: ${shadow.lg};
}
.navdock-icons {
  width: ${RAIL_W}px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: ${space.sm}px 0;
  position: relative;
  z-index: 2;
  /* 16 项分组导航：收紧间距保证常规视口一屏放下，极端小视口可滚动 */
  overflow-y: auto;
}
.navdock-icon {
  position: relative;
  width: 40px;
  height: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: ${radius.md}px;
  background: transparent;
  color: ${neutral[500]};
  font-size: ${fontSize.xl}px;
  line-height: 1;
  cursor: pointer;
  font-family: ${fontFamily.body};
  transition: background-color .15s ease, color .15s ease, transform .15s ease;
}
.navdock-icon:hover { background: color-mix(in srgb, var(--color-primary) 10%, transparent); color: ${NAV_ACTIVE_DEEP}; transform: translateY(-1px); }
.navdock-icon[data-active="true"] { background: color-mix(in srgb, var(--color-primary) 12%, transparent); color: ${NAV_ACTIVE}; }
.navdock-icon svg { width: 20px; height: 20px; }
.navdock-icon[data-active="true"] svg { stroke-width: 2; }
.navdock-group-divider { width: 22px; height: 1px; flex-shrink: 0; background: rgba(15,23,42,.12); margin: 1px 0; }
.dark .navdock-group-divider { background: rgba(255,255,255,.12); }
.navdock-toggle { margin-top: auto; opacity: .65; }
.navdock-toggle:hover { opacity: 1; transform: none; }
/* Activity Bar 指示条 */
.navdock-icon[data-active="true"]::before {
  content: "";
  position: absolute;
  left: -8px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 18px;
  border-radius: ${radius.pill}px;
  background: ${NAV_ACTIVE};
}
.navdock-panel {
  width: 0;
  opacity: 0;
  /* 水平裁剪保宽度动画，垂直超高时内部滚动（max-height 兜底） */
  overflow: hidden auto;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  transition: width .28s cubic-bezier(.22,1,.36,1), opacity .18s ease .06s;
  border-left: 1px solid rgba(15,23,42,.06);
}
.navdock-dock:hover .navdock-panel,
.navdock-dock:focus-within .navdock-panel,
.navdock-dock[data-pinned="true"] .navdock-panel {
  width: ${PANEL_W}px;
  opacity: 1;
}
.navdock-panel-inner {
  width: ${PANEL_W}px;
  padding: ${space.xl}px ${space.md}px ${space.lg}px;
  display: flex;
  flex-direction: column;
  gap: ${space.md}px;
  white-space: nowrap;
  min-height: 0;
}
.navdock-product { display: flex; align-items: center; gap: ${space.sm}px; }
.navdock-product-mark {
  width: 32px; height: 32px; flex-shrink: 0;
  border-radius: ${radius.md}px;
  background: ${NAV_ACTIVE_DEEP};
  color: #FFFFFF;
  display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: ${fontSize.md}px;
  box-shadow: ${shadow.sm};
}
.navdock-product-name { font-size: ${fontSize.md}px; font-weight: 600; color: ${neutral[900]}; line-height: 1.3; }
.navdock-product-sub { font-size: ${fontSize.xs}px; color: ${neutral[500]}; margin-top: 1px; }
.navdock-section-label { font-size: ${fontSize.xs}px; font-weight: 600; color: ${neutral[500]}; letter-spacing: .04em; }
.navdock-nav { display: flex; flex-direction: column; gap: 2px; }
.navdock-nav-item {
  display: flex; align-items: center; gap: ${space.sm + 2}px;
  padding: ${space.sm}px ${space.sm + 2}px;
  border: none; border-radius: ${radius.md}px; background: transparent;
  color: ${neutral[600]}; font-size: ${fontSize.md}px; text-align: left;
  cursor: pointer; font-family: ${fontFamily.body};
  transition: background-color .15s ease, color .15s ease;
}
.navdock-nav-item:hover { background: rgba(15,23,42,.05); color: ${neutral[900]}; }
.navdock-nav-item[data-active="true"] { background: color-mix(in srgb, var(--color-primary) 10%, transparent); color: ${NAV_ACTIVE_DEEP}; font-weight: 600; }
.navdock-nav-item-icon { display: inline-flex; align-items: center; justify-content: center; font-size: ${fontSize.md}px; line-height: 1; width: 18px; height: 18px; flex-shrink: 0; opacity: .9; }
.navdock-nav-item[data-active="true"] .navdock-nav-item-icon { opacity: 1; }
.navdock-extra {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: ${space.xs + 2}px;
}
/* 移动端降级：左侧 Dock 变为底部横向可滚动导航条，图标保留标题与高亮 */
@media (max-width: 767px) {
  .navdock-dock {
    left: 6px;
    right: 6px;
    bottom: 6px;
    top: auto;
    transform: none;
    width: auto;
    height: 52px;
    min-height: 0;
    max-height: none;
    flex-direction: row;
    border-radius: ${radius.lg}px;
  }
  .navdock-dock:hover,
  .navdock-dock:focus-within,
  .navdock-dock[data-pinned="true"] {
    width: auto;
    min-height: 0;
  }
  .navdock-icons {
    flex-direction: row;
    width: 100%;
    height: 100%;
    align-items: center;
    gap: 4px;
    padding: 4px 8px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .navdock-icons::-webkit-scrollbar { display: none; }
  .navdock-icon { flex-shrink: 0; width: 40px; height: 40px; }
  .navdock-icon[data-active="true"]::before { display: none; }
  .navdock-group-divider { width: 1px; height: 20px; margin: 0 2px; }
  .navdock-toggle, .navdock-panel { display: none; }
}
.dark .navdock-dock {
  background: rgba(30,41,59,.72);
  border: 1px solid rgba(255,255,255,.08);
}
.dark .navdock-panel {
  border-left: 1px solid rgba(255,255,255,.06);
}
.dark .navdock-nav-item:hover { background: rgba(255,255,255,.06); }
`;

export function NavDock({
  activeKey,
  projectName = "Agent 协作平台",
  items,
  onNavClick,
  children,
  style,
  className,
}: NavDockProps) {
  const navItems = items ?? NAV_ITEMS;
  // 按 group 聚合成组（保持声明顺序）：展开态渲染分组标题，收起态在组间插分隔线。
  const navGroups = (() => {
    const groups: Array<{ name: string; items: NavItem[] }> = [];
    for (const item of navItems) {
      const name = item.group ?? "";
      const last = groups[groups.length - 1];
      if (last && last.name === name) last.items.push(item);
      else groups.push({ name, items: [item] });
    }
    return groups;
  })();
  // 展开态：鼠标 hover / 键盘 focus-within / 触屏或键盘点击底部切换按钮固定（data-pinned）。
  // 此前仅 :hover，触屏与键盘用户无法展开看到文字导航。
  const [pinned, setPinned] = useState(false);
  return (
    <>
      <style>{dockCss}</style>
      <div
        data-testid="rail-bar"
        data-pinned={pinned ? "true" : "false"}
        className={`navdock-dock${className ? ` ${className}` : ""}`}
        style={style}
      >
        {/* 收起态：图标列（hover 高亮 + Activity Bar 指示条；按组插分隔线） */}
        <div className="navdock-icons">
          {navGroups.map((group, gi) => (
            <Fragment key={group.name || `group-${gi}`}>
              {gi > 0 && <span aria-hidden className="navdock-group-divider" />}
              {group.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  data-testid="rail-icon"
                  data-nav={item.key}
                  data-active={item.key === activeKey ? "true" : "false"}
                  aria-label={item.label}
                  title={item.label}
                  className="navdock-icon"
                  onClick={onNavClick ? () => onNavClick(item.key) : undefined}
                >
                  <Icon name={item.icon} size={20} strokeWidth={1.7} />
                </button>
              ))}
            </Fragment>
          ))}
          <button
            type="button"
            data-testid="rail-toggle"
            aria-label={pinned ? "收起导航面板" : "展开导航面板"}
            aria-expanded={pinned}
            aria-controls="navdock-panel"
            title={pinned ? "收起导航面板" : "展开导航面板"}
            className="navdock-icon navdock-toggle"
            onClick={() => setPinned((v) => !v)}
          >
            <Icon name={pinned ? "chevron-left" : "chevron-right"} size={16} />
          </button>
        </div>

        {/* 展开态：浮层面板（项目名 + 分组导航列表 + children 扩展槽） */}
        <div data-testid="rail-panel" id="navdock-panel" className="navdock-panel">
          <div className="navdock-panel-inner" style={baseFont}>
            <div className="navdock-product">
              <span className="navdock-product-mark" aria-hidden>
                A
              </span>
              <span>
                <span className="navdock-product-name" style={{ display: "block" }}>
                  {projectName}
                </span>
                <span className="navdock-product-sub" style={{ display: "block" }}>
                  智能体协作工作区
                </span>
              </span>
            </div>

            {navGroups.map((group, gi) => (
              <div key={group.name || `group-${gi}`}>
                <div
                  className="navdock-section-label"
                  style={{
                    marginBottom: space.xs,
                    marginTop: gi === 0 ? 0 : space.xs,
                    paddingLeft: space.sm + 2,
                  }}
                >
                  {group.name || "导航"}
                </div>
                <div className="navdock-nav">
                  {group.items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      data-testid="nav-item"
                      data-nav={item.key}
                      data-active={item.key === activeKey ? "true" : "false"}
                      className="navdock-nav-item"
                      onClick={onNavClick ? () => onNavClick(item.key) : undefined}
                    >
                      <span className="navdock-nav-item-icon" aria-hidden>
                        <Icon name={item.icon} size={16} />
                      </span>
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}

            {children && <div className="navdock-extra">{children}</div>}
          </div>
        </div>
      </div>
    </>
  );
}