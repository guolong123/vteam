"use client";

/**
 * CmdKPanel：Cmd+K 命令面板浮层（居中毛玻璃 + 遮罩，受控开关）
 *
 * 从 docs/agent-platform/prototypes/_shared/nav.tsx 原样迁移。
 * 结构 / 样式 / data-testid 与原型一致；token 引用统一走 src/theme/tokens.ts。
 * 受控开关：open 默认 false，父级 useState 管理；onClose 关闭（✕ / 遮罩 / Esc）。
 * 宿主容器需 position: relative。
 */
import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";
import { useFocusTrap } from "@/hooks/use-focus-trap";
import { Icon, type IconName } from "@/src/components/ui/icon";
import { NAV_ITEMS } from "./nav-dock";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ------------------------------ 导航语义常量 ------------------------------ */
const NAV_ACTIVE = "var(--color-primary)";
const NAV_ACTIVE_DEEP = "var(--color-primary)";

export interface CmdKItem {
  group: string;
  label: string;
  icon: IconName;
  /** 静态高亮（如「当前所在页」），与键盘光标叠加。键盘光标本身不再依赖此字段。 */
  active?: boolean;
  /** 直达路径（实体搜索结果使用；有值时由面板直接导航，不再走 AppShell 的 label 映射）。 */
  path?: string;
  /** 可选副标题（例如搜索到的任务状态/团队说明）。 */
  hint?: string;
}

export interface CmdKPanelProps {
  /** 是否展示（默认 false，受控开关；由父级 useState 管理） */
  open?: boolean;
  /** 关闭回调（✕ 按钮 / 遮罩点击 / Esc 键触发） */
  onClose?: () => void;
  /** 命令项（默认 DEFAULT_CMDK_ITEMS：「导航」组由 Dock NAV_ITEMS 派生，「操作」组自理） */
  items?: CmdKItem[];
  /** 点击命令项回调 */
  onSelect?: (label: string) => void;
  /** 底部提示区扩展插槽 */
  children?: ReactNode;
  style?: CSSProperties;
  className?: string;
}

/**
 * 「导航」组命令：**由 Dock 的 NAV_ITEMS 单源派生**，不手写第二份标签 / 图标。
 *
 * 历史缺陷（ISSUE-005 类）：此处曾硬编码 7 条「切换项目 / 任务看板 / …」，
 * 与 Dock 的 10 项各自维护，先后漏掉「团队管理」「记忆管理」——命令面板搜「记忆」
 * 返回「无匹配命令」，键盘用户无法直达该页（Dock 与 Cmd+K 双入口不一致）。
 * 现改为 map 派生：NAV_ITEMS 增删一项，「导航」组自动跟随，结构上杜绝漂移。
 * （keys：teams/agents/workers/models/git-repos/skills/plugins/integrations/users/roles/memories）
 */
export const DEFAULT_CMDK_NAV_ITEMS: CmdKItem[] = NAV_ITEMS.map((item) => ({
  group: "导航",
  label: item.label,
  icon: item.icon,
}));

/** 「操作」组快捷命令（非导航目标，与 Dock 无关） */
export const DEFAULT_CMDK_ACTION_ITEMS: CmdKItem[] = [
  { group: "操作", label: "新建任务", icon: "plus" },
];

export const DEFAULT_CMDK_ITEMS: CmdKItem[] = [
  ...DEFAULT_CMDK_NAV_ITEMS,
  ...DEFAULT_CMDK_ACTION_ITEMS,
];

const navAnimStyle = `
  @keyframes navshared-blink { 0%,100%{opacity:1} 50%{opacity:0} }
  @keyframes navshared-pop { from{opacity:0; transform:translateY(8px) scale(.985)} to{opacity:1; transform:none} }
  @keyframes navshared-fade { from{opacity:0} to{opacity:1} }
`;

const panelCss = navAnimStyle + `
.navcmdk-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 12%;
}
.navcmdk-mask {
  position: absolute;
  inset: 0;
  background-color: rgba(15,23,42,.32);
  animation: navshared-fade .18s ease-out;
}
.navcmdk-panel {
  position: relative;
  width: 600px;
  max-width: calc(100% - 48px);
  max-height: min(560px, 74%);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: ${radius.lg}px;
  background-color: rgba(255,255,255,.84);
  backdrop-filter: blur(20px) saturate(1.5);
  -webkit-backdrop-filter: blur(20px) saturate(1.5);
  border: 1px solid rgba(255,255,255,.72);
  box-shadow: ${shadow.lg};
  animation: navshared-pop .16s ease-out;
}
.dark .navcmdk-panel {
  background-color: rgba(30,41,59,.88);
  border: 1px solid rgba(255,255,255,.12);
}
.dark .navcmdk-item:hover { background: rgba(255,255,255,.06); }
.dark .navcmdk-close:hover { background-color: rgba(255,255,255,.08); }
.navcmdk-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: ${space.md}px;
  padding: ${space.sm + 2}px ${space.md}px;
  border-radius: ${radius.md}px;
  border: none;
  cursor: pointer;
  text-align: left;
  background: transparent;
  color: ${neutral[700]};
  font-family: ${fontFamily.body};
  transition: background-color .15s ease, color .15s ease;
}
.navcmdk-item:hover { background: rgba(15,23,42,.05); color: ${neutral[900]}; }
.navcmdk-item[data-active="true"] { background: ${NAV_ACTIVE_DEEP}; color: #FFFFFF; }
.navcmdk-item-icon {
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  border-radius: ${radius.sm}px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: ${fontSize.lg}px;
  line-height: 1;
  background-color: ${neutral[100]};
  color: ${NAV_ACTIVE};
}
.navcmdk-item[data-active="true"] .navcmdk-item-icon { background: rgba(255,255,255,.18); color: #FFFFFF; }
.navcmdk-item-label {
  flex: 1;
  min-width: 0;
  font-size: ${fontSize.md}px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.navcmdk-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  margin-left: ${space.xs}px;
  border-radius: 50%;
  border: none;
  cursor: pointer;
  background: transparent;
  color: ${neutral[500]};
  font-size: ${fontSize.lg}px;
  line-height: 1;
  transition: background-color .15s ease, color .15s ease;
}
.navcmdk-close:hover { background-color: ${neutral[100]}; color: ${neutral[900]}; }
`;

export function CmdKPanel({
  open = false,
  items = DEFAULT_CMDK_ITEMS,
  onSelect,
  onClose,
  children,
  style,
  className,
}: CmdKPanelProps) {
  const router = useRouter();
  // 搜索关键词（受控）：输入后按 label/group 过滤，并额外搜索实体（团队/任务/成员/Agent）
  const [query, setQuery] = useState("");
  // 防抖后的关键词：实体搜索每 200ms 合并一次请求
  const [entityQuery, setEntityQuery] = useState("");
  // 键盘光标（filteredItems 下标）。data-active 原本就是为它设计的，但此前没有任何
  // 调用方给 CmdKItem.active 赋值，故底部的「↑↓ 选择 / ↵ 打开」提示一直落空。
  const [cursor, setCursor] = useState(0);

  // 重新打开时重置搜索词与光标：面板每次打开都展示全部命令，光标停在首项
  useEffect(() => {
    if (open) {
      setQuery("");
      setEntityQuery("");
      setCursor(0);
    }
  }, [open]);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setEntityQuery("");
      return;
    }
    const timer = setTimeout(() => setEntityQuery(q), 200);
    return () => clearTimeout(timer);
  }, [query]);

  // 实体搜索：容错并行（各端点失败/无权限时静默跳过，不阻塞其余结果）
  const entitiesQuery = useQuery({
    queryKey: ["cmdk-entities", entityQuery],
    queryFn: async () => {
      const q = entityQuery;
      const [teams, tasks, members, agents] = await Promise.allSettled([
        api.get<{ items: Array<{ id: string; name: string }> }>("/teams", {
          query: { name: q, page: 1, pageSize: 5 },
        }),
        api.get<{ items: Array<{ id: string; title: string; status: string }> }>("/tasks", {
          query: { keyword: q, page: 1, pageSize: 5 },
        }),
        api.get<{ items: Array<{ id: string; name: string }> }>("/members", {
          query: { keyword: q, page: 1, pageSize: 5 },
        }),
        api.get<{ items: Array<{ id: string; name: string; agentKey?: string | null }> }>("/agents", {
          query: { page: 1, pageSize: 100 },
        }),
      ]);
      const out: CmdKItem[] = [];
      if (teams.status === "fulfilled") {
        for (const t of teams.value.items ?? []) {
          out.push({
            group: "团队",
            label: t.name,
            icon: "teams",
            path: `/teams/${encodeURIComponent(t.id)}`,
            hint: "打开团队详情",
          });
        }
      }
      if (tasks.status === "fulfilled") {
        for (const t of tasks.value.items ?? []) {
          out.push({
            group: "任务",
            label: t.title,
            icon: "tasks",
            path: `/tasks?taskId=${encodeURIComponent(t.id)}`,
            hint: "打开任务详情",
          });
        }
      }
      if (members.status === "fulfilled") {
        for (const m of members.value.items ?? []) {
          out.push({
            group: "成员",
            label: m.name,
            icon: "users",
            path: `/members?keyword=${encodeURIComponent(m.name)}`,
            hint: "在成员库中查看",
          });
        }
      }
      if (agents.status === "fulfilled") {
        const ql = q.toLowerCase();
        const matched = (agents.value.items ?? []).filter(
          (a) =>
            a.name.toLowerCase().includes(ql) ||
            (a.agentKey ?? "").toLowerCase().includes(ql),
        );
        for (const a of matched.slice(0, 5)) {
          out.push({
            group: "Agent",
            label: a.agentKey ? `${a.name} · ${a.agentKey}` : a.name,
            icon: "agents",
            path: "/agents",
            hint: "打开 Agent 管理",
          });
        }
      }
      return out;
    },
    enabled: open && entityQuery.length > 0,
    staleTime: 15_000,
    retry: false,
  });

  // Esc 键关闭：open 时才挂监听，卸载/关闭时清理
  useEffect(() => {
    if (!open || !onClose) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  const panelRef = useFocusTrap<HTMLDivElement>(open, onClose ?? (() => {}));

  // 过滤：大小写不敏感，按 label/group includes 匹配；空串时保留全部
  const q = query.trim().toLowerCase();
  const staticItems = items.filter(
    (item) =>
      !q ||
      item.label.toLowerCase().includes(q) ||
      item.group.toLowerCase().includes(q),
  );
  // 关键词非空时合并实体搜索结果（等防抖关键词与当前输入一致才展示，避免旧结果闪现）
  const entityItems = useMemo(
    () =>
      q &&
      entityQuery.trim().toLowerCase() === q
        ? entitiesQuery.data ?? []
        : [],
    [q, entityQuery, entitiesQuery.data],
  );
  const filteredItems = useMemo(
    () => [...staticItems, ...entityItems],
    [staticItems, entityItems],
  );

  const itemKeyOf = (item: CmdKItem) =>
    `${item.group}|${item.label}|${item.path ?? ""}`;

  // 输入会缩短列表，光标下标须夹紧，否则可能指向已不存在的项
  const cursorIndex = filteredItems.length > 0 ? Math.min(cursor, filteredItems.length - 1) : -1;
  // 以唯一 key 匹配光标项（分组各自累计会每组从 0 重新计数；同 label 跨组也会撞车）
  const cursorKey = cursorIndex >= 0 ? itemKeyOf(filteredItems[cursorIndex]) : null;

  const selectItem = (item: CmdKItem) => {
    if (item.path) {
      onClose?.();
      router.push(item.path);
      return;
    }
    onSelect?.(item.label);
  };

  // 光标移动后把选中项滚进视口；nearest 只在必要时滚动，不带动整页
  useEffect(() => {
    if (!open) return;
    panelRef.current
      ?.querySelector<HTMLElement>('.navcmdk-item[data-active="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open, cursorIndex, query]);

  // ↑↓ 循环移动光标，↵ 打开当前项。监听挂在搜索框上：面板打开时焦点恒在此，
  // 挂在 window 会抢走输入框内的方向键（文本编辑需要）。
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (filteredItems.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((i) => (i + 1) % filteredItems.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((i) => (i - 1 + filteredItems.length) % filteredItems.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = filteredItems[cursorIndex];
      if (item) selectItem(item);
    }
  };

  // 按 group 保序分组
  const groups: { group: string; items: CmdKItem[] }[] = [];
  for (const item of filteredItems) {
    const g = groups.find((x) => x.group === item.group);
    if (g) g.items.push(item);
    else groups.push({ group: item.group, items: [item] });
  }

  if (!open) return null;

  return (
    <div
      data-testid="cmdk-panel"
      className={`navcmdk-overlay${className ? ` ${className}` : ""}`}
      style={baseFont}
    >
      <style>{panelCss}</style>
      {/* 轻遮罩：主体内容仍然可辨，点击关闭 */}
      <div aria-hidden className="navcmdk-mask" onClick={onClose} />

      {/* 面板：毛玻璃 + 圆角 + 阴影 */}
      <div ref={panelRef} className="navcmdk-panel" role="dialog" aria-modal="true" aria-label="命令面板" style={style}>
        {/* 搜索输入（光标闪烁模拟聚焦态） */}
        <div
          data-testid="cmdk-search"
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            padding: `${space.lg}px ${space.xl}px`,
            borderBottom: `1px solid ${neutral[200]}`,
            backgroundColor: "color-mix(in srgb, var(--color-surface) 70%, transparent)",
          }}
        >
          <span aria-hidden style={{ fontSize: 18, color: neutral[500], lineHeight: 1 }}>
            ⌕
          </span>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入命令、页面名，或搜索团队 / 任务 / 成员…"
            aria-label="筛选命令或搜索团队、任务、成员"
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",

              background: "transparent",
              fontSize: fontSize.xl,
              fontWeight: 500,
              color: neutral[900],
              fontFamily: fontFamily.body,
              padding: 0,
            }}
          />
          {/* 模拟光标：输入非空时隐藏，避免与真实光标双闪烁 */}
          {query.length === 0 && (
            <span
              aria-hidden
              style={{
                width: 2,
                height: 18,
                flexShrink: 0,
                borderRadius: 1,
                backgroundColor: NAV_ACTIVE_DEEP,
                animation: "navshared-blink 1.05s step-end infinite",
              }}
            />
          )}
          <span
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.sm,
              padding: "1px 6px",
              flexShrink: 0,
            }}
          >
            ESC
          </span>
          {/* 关闭按钮：右上角 ✕（圆形 hover） */}
          <button
            type="button"
            data-testid="cmdk-close"
            aria-label="关闭命令面板"
            className="navcmdk-close"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {/* 命令分组列表 */}
        <div style={{ flex: 1, overflow: "auto", padding: space.sm }}>
          {groups.length === 0 ? (
            <div
              style={{
                padding: `${space.sm + 2}px ${space.md}px`,
                fontSize: fontSize.md,
                color: neutral[500],
                textAlign: "center",
              }}
            >
              没有匹配的命令或页面
            </div>
          ) : (
            groups.map((g) => (
            <div key={g.group}>
              <div
                style={{
                  padding: `${space.sm}px ${space.md}px ${space.xs}px`,
                  fontSize: fontSize.xs,
                  fontWeight: 600,
                  color: neutral[500],
                  textTransform: "uppercase",
                  letterSpacing: 0.06,
                }}
              >
                {g.group}
              </div>
              {g.items.map((item) => (
                <button
                  key={itemKeyOf(item)}
                  type="button"
                  data-testid="cmdk-item"
                  data-active={
                    itemKeyOf(item) === cursorKey || item.active === true
                      ? "true"
                      : "false"
                  }
                  className="navcmdk-item"
                  onClick={() => selectItem(item)}
                >
                  <span className="navcmdk-item-icon" aria-hidden>
                    <Icon name={item.icon} size={16} />
                  </span>
                  <span className="navcmdk-item-label">{item.label}</span>
                  {item.hint && (
                    <span
                      style={{
                        fontSize: fontSize.xs,
                        color: neutral[500],
                        marginLeft: "auto",
                        flexShrink: 0,
                      }}
                    >
                      {item.hint}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ))
          )}
        </div>

        {/* 底部提示（children 可覆盖） */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.lg,
            padding: `${space.sm}px ${space.lg}px`,
            borderTop: `1px solid ${neutral[200]}`,
            backgroundColor: "color-mix(in srgb, var(--color-surface) 70%, transparent)",
            fontSize: fontSize.xs,
            color: neutral[500],
          }}
        >
          {children ?? (
            <>
              <span>↑↓ 选择</span>
              <span>↵ 打开</span>
              <span>⌘K 唤起</span>
              <span style={{ marginLeft: "auto" }}>Dock 常驻 · ⌘K 全览</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}