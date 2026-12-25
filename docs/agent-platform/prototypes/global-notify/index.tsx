/**
 * 全局通知原型（顶栏铃铛 + 通知下拉面板）
 * ============================================================
 * 功能目标：群内 Agent @ 用户、或群内 Agent 全部停止运行时，生成
 * 全局通知，在任意页面都能通过顶栏「铃铛」看到提醒（不局限于群聊页）。
 *
 * 交互演示（纯前端状态，无后端）：
 * - 顶栏铃铛 + 未读角标（实时计数，99+ 封顶）；面板默认展开便于查看；
 * - 下拉面板：全部 / @提及 / 群停止 三个页签（带计数），
 *   条目点击即标已读；面板头「全部已读」一键清零；
 * - 两类通知的视觉区分：
 *   · @提及 —— 蓝色 @ 图标 + 发送者头像角标；
 *   · 群内 Agent 全部停止 —— 琥珀色暂停图标（警示但非错误）；
 * - 未读条目：白底 + 标题加粗 + 蓝色圆点；已读条目：灰底弱化；
 * - 「查看全部通知」→ 通知中心页（见 notification-center 原型）；
 * - mobile：铃铛面板变为全屏抽屉，隐藏 Dock。
 *
 * 对应实现要点（供后端/前端落地参考）：
 * - 触发器 1 `mention`：消息落库时 mentions 含 {type:'user', userId=接收者}
 *   → 为该用户写一条通知；`@all` → 团队内全部人类成员（设置可关）；
 *   自己发的消息不通知自己；同消息同用户去重（dedupKey）。
 *   （现状：user mention 仅校验落库，无任何通知 —— 本功能补全闭环）
 * - 触发器 2 `group_all_stopped`：团队群内全部 agent 会话从「有运行中」
 *   转为「全部非运行中」（idle/stopped/failed/worker 离线）时通知一次；
 *   状态翻转去重（agent 恢复运行后重置，再停再通知）；
 *   接收人 = 团队内全部人类成员（team_user_members）。
 * - 送达：复用 RealtimeService（SSE）推 notification.created，角标实时更新；
 * - 数据：新增 notifications 表（每接收人一行，readAt 行上，ntf_ 前缀）。
 */
import { useState } from "react";
import type { CSSProperties } from "react";
import type { PrototypeDef, PrototypeRenderProps } from "@md-docs/prototypes/types";
import { AgentAvatar, ChatBubble, MessageInput } from "../_shared/components";
import { NavDock, NavTopBar } from "../_shared/nav";
import type { RoleKey } from "../_shared/styles";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "../_shared/styles";

/* ----------------------------- mock 数据 ----------------------------- */

type NotifyType = "mention" | "group_stopped";

interface NotifyItem {
  id: string;
  type: NotifyType;
  /** 标题：如「李四 提到了你」「群内 Agent 已全部停止」 */
  title: string;
  /** 摘要：消息正文节选 / 停止详情 */
  body: string;
  /** 来源团队群（点击跳转目标） */
  team: string;
  /** 相对时间（演示值） */
  time: string;
  read: boolean;
  /** @提及的发送者（渲染头像角标） */
  sender?: { name: string; role: RoleKey };
  /** 是否 @all 广播 */
  mentionAll?: boolean;
}

const INITIAL_ITEMS: NotifyItem[] = [
  {
    id: "n1",
    type: "mention",
    title: "李四 提到了你",
    body: "@张三 未读角标的交互稿完成了，麻烦评审一下文案，确认是否随本迭代上线。",
    team: "数据平台改造",
    time: "5 分钟前",
    read: false,
    sender: { name: "李四", role: "product" },
  },
  {
    id: "n2",
    type: "group_stopped",
    title: "群内 Agent 已全部停止",
    body: "团队群「数据平台改造」的 4 个 Agent（产品 / 架构 / 开发 / 测试）均已停止运行。最近任务「统计看板改版」已于 12 分钟前完成并归档。",
    team: "数据平台改造",
    time: "12 分钟前",
    read: false,
  },
  {
    id: "n3",
    type: "mention",
    mentionAll: true,
    title: "王五 提及了所有人",
    body: "@all 今晚 22:00 联调环境升级版本，请提前保存工作，避免在升级窗口内执行长任务。",
    team: "平台工程组",
    time: "1 小时前",
    read: false,
    sender: { name: "王五", role: "developer" },
  },
  {
    id: "n4",
    type: "mention",
    title: "赵六 提到了你",
    body: "@张三 请确认 TC-102 的验收标准（连续失败重试 3 次），确认后我这边跑回归。",
    team: "数据平台改造",
    time: "3 小时前",
    read: true,
    sender: { name: "赵六", role: "tester" },
  },
  {
    id: "n5",
    type: "group_stopped",
    title: "群内 Agent 已全部停止",
    body: "团队群「平台工程组」的 3 个 Agent 均已停止运行。最近任务「网关灰度发布」已完成。",
    team: "平台工程组",
    time: "昨天 18:40",
    read: true,
  },
];

/* ----------------------------- 视觉 token ----------------------------- */

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const brand = {
  blue: "#2563EB",
  blueBg: "#EFF6FF",
  blueBorder: "#BFDBFE",
  amber: "#D97706",
  amberBg: "#FFFBEB",
  amberBorder: "#FDE68A",
  danger: "#EF4444",
};

const scopedCss = `
@keyframes gn-pop { from { opacity: 0; transform: translateY(-6px) scale(.985); } to { opacity: 1; transform: none; } }
.gn-panel { animation: gn-pop .18s cubic-bezier(.22,1,.36,1); }
.gn-item { transition: background .12s ease; }
.gn-item:hover { background: ${neutral[100]} !important; }
.gn-item-body { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.gn-bell-btn { transition: background .12s ease, border-color .12s ease; }
.gn-bell-btn:hover { background: ${neutral[100]} !important; }
`;

/* ----------------------------- 图标 ----------------------------- */

function BellIcon({ size = 18, color }: { size?: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden>
      <path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z" />
    </svg>
  );
}

function PauseIcon({ size = 15, color }: { size?: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden>
      <path d="M8 5h3v14H8V5zm5 0h3v14h-3V5z" />
    </svg>
  );
}

/* ----------------------------- 通知类型图标 ----------------------------- */

function TypeIcon({ item }: { item: NotifyItem }) {
  const isMention = item.type === "mention";
  const theme = isMention
    ? { bg: brand.blueBg, border: brand.blueBorder, color: brand.blue }
    : { bg: brand.amberBg, border: brand.amberBorder, color: brand.amber };
  return (
    <span style={{ position: "relative", flexShrink: 0, lineHeight: 0 }}>
      <span
        data-testid="notify-type-icon"
        data-type={item.type}
        style={{
          width: 36,
          height: 36,
          borderRadius: radius.md,
          backgroundColor: theme.bg,
          border: `1px solid ${theme.border}`,
          color: theme.color,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {isMention ? (
          <span style={{ fontSize: 16, fontWeight: 700, lineHeight: 1, fontFamily: fontFamily.body }}>@</span>
        ) : (
          <PauseIcon color={theme.color} />
        )}
      </span>
      {item.sender && (
        <span
          style={{
            position: "absolute",
            right: -5,
            bottom: -5,
            borderRadius: "50%",
            border: "2px solid #FFFFFF",
            lineHeight: 0,
          }}
        >
          <AgentAvatar role={item.sender.role} size="sm" dot={false} initials={item.sender.name.slice(0, 1)} />
        </span>
      )}
    </span>
  );
}

/* ----------------------------- 通知条目 ----------------------------- */

const teamChipStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  padding: "1px 8px",
  borderRadius: radius.pill,
  backgroundColor: neutral[100],
  color: neutral[500],
  fontSize: fontSize.xs,
  lineHeight: 1.6,
  whiteSpace: "nowrap",
};

function NotifyRow({ item, onRead }: { item: NotifyItem; onRead: (id: string) => void }) {
  return (
    <div
      className="gn-item"
      data-testid="notify-item"
      data-id={item.id}
      data-read={item.read ? "true" : "false"}
      onClick={() => onRead(item.id)}
      title="点击标记已读并跳转到对应群聊（演示）"
      style={{
        display: "flex",
        gap: space.md,
        padding: `${space.md}px ${space.lg}px`,
        borderBottom: `1px solid ${neutral[100]}`,
        backgroundColor: item.read ? neutral[50] : "#FFFFFF",
        cursor: "pointer",
        ...baseFont,
      }}
    >
      <TypeIcon item={item} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: space.sm }}>
          <span
            style={{
              fontSize: fontSize.md,
              fontWeight: item.read ? 500 : 600,
              color: item.read ? neutral[500] : neutral[900],
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {item.title}
          </span>
          <span style={{ marginLeft: "auto", fontSize: fontSize.xs, color: neutral[400], flexShrink: 0 }}>{item.time}</span>
        </div>
        <div className="gn-item-body" style={{ marginTop: 2, fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.5 }}>
          {item.body}
        </div>
        <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: space.sm }}>
          <span style={teamChipStyle}>{item.team}</span>
          {!item.read && (
            <span
              data-testid="notify-unread-dot"
              aria-label="未读"
              style={{ width: 7, height: 7, borderRadius: "50%", backgroundColor: brand.blue, flexShrink: 0 }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ----------------------------- 面板内容 ----------------------------- */

const TABS = [
  { key: "all", label: "全部" },
  { key: "mention", label: "@提及" },
  { key: "stopped", label: "群停止" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

interface PanelBodyProps {
  items: NotifyItem[];
  tab: TabKey;
  setTab: (t: TabKey) => void;
  unread: number;
  onRead: (id: string) => void;
  onMarkAll: () => void;
  onClose: () => void;
}

function PanelBody({ items, tab, setTab, unread, onRead, onMarkAll, onClose }: PanelBodyProps) {
  const counts: Record<TabKey, number> = {
    all: items.length,
    mention: items.filter((i) => i.type === "mention").length,
    stopped: items.filter((i) => i.type === "group_stopped").length,
  };
  const filtered =
    tab === "all" ? items : items.filter((i) => i.type === (tab === "mention" ? "mention" : "group_stopped"));

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, ...baseFont }}>
      {/* 头部：标题 + 未读数 + 操作 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: `${space.md}px ${space.lg}px`,
          borderBottom: `1px solid ${neutral[100]}`,
          flexShrink: 0,
        }}
      >
        <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>通知</span>
        {unread > 0 && (
          <span
            data-testid="notify-unread-count"
            style={{
              fontSize: fontSize.xs,
              fontWeight: 600,
              color: brand.blue,
              backgroundColor: brand.blueBg,
              padding: "1px 8px",
              borderRadius: radius.pill,
            }}
          >
            {unread} 条未读
          </span>
        )}
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: space.sm }}>
          <button
            type="button"
            data-testid="notify-mark-all"
            disabled={unread === 0}
            onClick={onMarkAll}
            style={{
              border: "none",
              background: "none",
              padding: 0,
              color: brand.blue,
              fontSize: fontSize.sm,
              fontWeight: 500,
              cursor: unread === 0 ? "default" : "pointer",
              opacity: unread === 0 ? 0.4 : 1,
              fontFamily: fontFamily.body,
            }}
          >
            全部已读
          </button>
          <button
            type="button"
            data-testid="notify-close"
            aria-label="关闭通知面板"
            onClick={onClose}
            style={{
              width: 26,
              height: 26,
              borderRadius: radius.sm,
              border: "none",
              background: "none",
              color: neutral[400],
              fontSize: 14,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ✕
          </button>
        </div>
      </div>

      {/* 页签 */}
      <div
        style={{
          display: "flex",
          gap: space.xs,
          padding: `${space.sm}px ${space.lg}px`,
          borderBottom: `1px solid ${neutral[100]}`,
          flexShrink: 0,
        }}
      >
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              data-testid={`notify-tab-${t.key}`}
              data-active={active ? "true" : "false"}
              onClick={() => setTab(t.key)}
              style={{
                padding: "3px 10px",
                borderRadius: radius.pill,
                border: "none",
                cursor: "pointer",
                fontSize: fontSize.sm,
                fontWeight: active ? 600 : 400,
                backgroundColor: active ? brand.blueBg : "transparent",
                color: active ? brand.blue : neutral[500],
                fontFamily: fontFamily.body,
              }}
            >
              {t.label}
              {counts[t.key] > 0 ? ` ${counts[t.key]}` : ""}
            </button>
          );
        })}
      </div>

      {/* 列表 */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {filtered.length === 0 ? (
          <div
            style={{
              height: "100%",
              minHeight: 220,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: space.sm,
              padding: space.xxl,
              textAlign: "center",
            }}
          >
            <span
              style={{
                width: 52,
                height: 52,
                borderRadius: "50%",
                backgroundColor: neutral[100],
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <BellIcon size={24} color={neutral[300]} />
            </span>
            <span style={{ fontSize: fontSize.md, color: neutral[500], fontWeight: 500 }}>
              {unread === 0 ? "全部已读" : "暂无通知"}
            </span>
            <span style={{ fontSize: fontSize.xs, color: neutral[400], lineHeight: 1.6 }}>
              有人 @你 或群内 Agent 全部停止时
              <br />
              会在这里实时出现
            </span>
          </div>
        ) : (
          filtered.map((item) => <NotifyRow key={item.id} item={item} onRead={onRead} />)
        )}
      </div>

      {/* 底部：查看全部 */}
      <div
        style={{
          padding: `${space.sm}px`,
          borderTop: `1px solid ${neutral[100]}`,
          textAlign: "center",
          flexShrink: 0,
          backgroundColor: "#FFFFFF",
        }}
      >
        <button
          type="button"
          data-testid="notify-view-all"
          title="前往通知中心（演示）"
          style={{
            border: "none",
            background: "none",
            color: brand.blue,
            fontSize: fontSize.sm,
            fontWeight: 500,
            cursor: "pointer",
            padding: "4px 8px",
            fontFamily: fontFamily.body,
          }}
        >
          查看全部通知 →
        </button>
      </div>
    </div>
  );
}

/* ----------------------------- 群聊背景（上下文演示） ----------------------------- */

function ChatHeader() {
  return (
    <div
      style={{
        height: 56,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        gap: space.md,
        padding: `0 ${space.lg}px`,
        backgroundColor: "#FFFFFF",
        borderBottom: `1px solid ${neutral[200]}`,
        ...baseFont,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 32,
          height: 32,
          borderRadius: radius.md,
          backgroundColor: brand.blue,
          color: "#FFFFFF",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: fontSize.md,
          fontWeight: 600,
          flexShrink: 0,
        }}
      >
        数
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900], lineHeight: 1.3 }}>数据平台改造</div>
        <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>团队群 · 4 名成员 · 最近任务已完成</div>
      </div>
      <span aria-hidden style={{ marginLeft: "auto", color: neutral[400], fontSize: fontSize.lg }}>⋯</span>
    </div>
  );
}

function ChatBackground() {
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      <ChatHeader />
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: `${space.lg}px ${space.xl}px`,
          display: "flex",
          flexDirection: "column",
          gap: space.md,
        }}
      >
        <ChatBubble type="system" text="任务「统计看板改版」已完成并归档" />
        <ChatBubble
          type="agent"
          author="李四"
          role="product"
          time="10:24"
          text="@张三 未读角标的交互稿完成了，麻烦评审一下文案，确认是否随本迭代上线。"
        />
        <ChatBubble type="user" time="10:26" text="收到，我现在看一下。" />
        <ChatBubble type="agent" author="王五" role="developer" time="10:31" text="开发分支已合到集成分支，等测试回归通过就可以提测。" />
      </div>
      <MessageInput
        placeholder="输入消息，@ 提及 Agent 或团队成员…"
        style={{ border: "none", borderTop: `1px solid ${neutral[200]}`, borderRadius: 0 }}
      />
    </div>
  );
}

/* ----------------------------- 页面主体 ----------------------------- */

function GlobalNotify({ device }: PrototypeRenderProps) {
  const isMobile = device === "mobile";
  // 面板默认展开：便于原型评审直接看到通知面板形态
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<TabKey>("all");
  const [items, setItems] = useState<NotifyItem[]>(INITIAL_ITEMS);
  const unread = items.filter((i) => !i.read).length;

  const markRead = (id: string) => setItems((prev) => prev.map((i) => (i.id === id ? { ...i, read: true } : i)));
  const markAll = () => setItems((prev) => prev.map((i) => ({ ...i, read: true })));
  const closePanel = () => setOpen(false);

  /* 顶栏铃铛（含未读角标） */
  const bell = (
    <span style={{ position: "relative", display: "inline-flex", lineHeight: 0 }}>
      <button
        type="button"
        className="gn-bell-btn"
        data-testid="notify-bell"
        aria-label={unread > 0 ? `全局通知（${unread} 条未读）` : "全局通知"}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        style={{
          width: 36,
          height: 36,
          borderRadius: radius.md,
          border: `1px solid ${open ? brand.blueBorder : neutral[200]}`,
          backgroundColor: open ? brand.blueBg : "#FFFFFF",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
        }}
      >
        <BellIcon size={18} color={open || unread > 0 ? brand.blue : neutral[500]} />
      </button>
      {unread > 0 && (
        <span
          data-testid="notify-badge"
          style={{
            position: "absolute",
            top: -6,
            right: -6,
            minWidth: 17,
            height: 17,
            padding: "0 4px",
            borderRadius: radius.pill,
            backgroundColor: brand.danger,
            color: "#FFFFFF",
            fontSize: 10,
            fontWeight: 700,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            border: "2px solid #FFFFFF",
            fontFamily: fontFamily.body,
          }}
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </span>
  );

  const panelBody = (
    <PanelBody
      items={items}
      tab={tab}
      setTab={setTab}
      unread={unread}
      onRead={markRead}
      onMarkAll={markAll}
      onClose={closePanel}
    />
  );

  /* ---------------- mobile：紧凑顶栏 + 全屏抽屉 ---------------- */
  if (isMobile) {
    return (
      <div
        data-testid="global-notify-root"
        style={{
          height: "100%",
          minHeight: 640,
          position: "relative",
          display: "flex",
          flexDirection: "column",
          backgroundColor: neutral[50],
          ...baseFont,
        }}
      >
        <style>{scopedCss}</style>
        {/* 紧凑顶栏 */}
        <div
          style={{
            height: 56,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            padding: "0 14px",
            backgroundColor: "#FFFFFF",
            borderBottom: `1px solid ${neutral[200]}`,
          }}
        >
          <span aria-hidden style={{ color: neutral[400], fontSize: 18, lineHeight: 1 }}>‹</span>
          <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>消息</span>
          <span style={{ marginLeft: "auto" }}>{bell}</span>
        </div>
        <ChatBackground />
        {open && (
          <>
            <div onClick={closePanel} style={{ position: "absolute", inset: 0, zIndex: 55 }} />
            <div
              className="gn-panel"
              data-testid="notify-panel"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: 56,
                bottom: 0,
                zIndex: 60,
                backgroundColor: "#FFFFFF",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              {panelBody}
            </div>
          </>
        )}
      </div>
    );
  }

  /* ---------------- desktop：顶栏铃铛 + 悬浮下拉面板 ---------------- */
  return (
    <div
      data-testid="global-notify-root"
      style={{ height: "100%", minHeight: 720, position: "relative", backgroundColor: neutral[50], ...baseFont }}
    >
      <style>{scopedCss}</style>
      <NavTopBar breadcrumb={["Agent 协作平台", "消息"]} userName="张三" userRole="项目管理员">
        {bell}
      </NavTopBar>

      {/* 内容区：群聊上下文（左侧避让 Dock） */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 60,
          bottom: 0,
          display: "flex",
          paddingLeft: 76,
          overflow: "hidden",
        }}
      >
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", borderLeft: `1px solid ${neutral[200]}`, backgroundColor: neutral[50] }}>
          <ChatBackground />
        </div>
      </div>

      <NavDock activeKey="messages" projectName="Agent 协作平台" />

      {open && (
        <>
          {/* 透明遮罩：点击面板外关闭（z 低于面板、高于 Dock） */}
          <div onClick={closePanel} style={{ position: "absolute", inset: 0, zIndex: 55 }} />
          <div
            className="gn-panel"
            data-testid="notify-panel"
            style={{
              position: "absolute",
              top: 68,
              right: space.xl,
              width: 392,
              maxHeight: 560,
              zIndex: 60,
              display: "flex",
              flexDirection: "column",
              backgroundColor: "#FFFFFF",
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.lg,
              boxShadow: shadow.lg,
              overflow: "hidden",
            }}
          >
            {panelBody}
          </div>
        </>
      )}
    </div>
  );
}

const def: PrototypeDef = {
  meta: {
    id: "global-notify",
    name: "全局通知-铃铛面板",
    group: "全局通知",
    description: "顶栏铃铛 + 未读角标 + 通知下拉面板：@提及 与 群内Agent全部停止 两类全局通知（PC 悬浮面板 / 移动端全屏抽屉）",
    device: "both",
  },
  Component: GlobalNotify,
};

export default def;
