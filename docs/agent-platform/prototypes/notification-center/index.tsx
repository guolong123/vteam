/**
 * 全局通知原型（通知中心页：列表 + 设置 · 渠道绑定）
 * ============================================================
 * 与 global-notify（顶栏铃铛面板）配套：铃铛面板的「查看全部通知」进入本页。
 *
 * 页签 1 · 通知列表：
 * - 过滤：类型（全部 / @提及 / 群停止）+ 团队 + 已读状态；
 * - 按日期分组（今天 / 昨天 / 更早），未读蓝点 + 白底加粗，已读弱化；
 * - 行操作：hover 出现「标为已读 / 删除」；工具栏「全部已读 / 清空已读」；
 * - 点击条目 → 跳转对应群聊并定位消息（原型演示为标已读）。
 *
 * 页签 2 · 通知设置（本次迭代重点：设置中绑定通知渠道）：
 * - 通知开关：@提及我 / @all 广播 / 群内 Agent 全部停止 / 免打扰时段；
 * - **通知渠道绑定**：把全局通知推送到外部 IM / Webhook——
 *   · 已绑定渠道列表：类型图标 + 名称 + 最近投递状态（成功/失败+原因+重试）
 *     + 订阅事件（@提及 / 群停止 独立勾选）+ 操作（测试发送 / 解绑）；
 *   · 「+ 绑定渠道」弹窗：选类型（企微群机器人 / Webhook）→ 填名称与
 *     Webhook 地址（企微为机器人 Webhook Key，Webhook 可加签密钥）→
 *     勾选订阅事件 → 测试发送 → 绑定；
 * - 渠道实体复用现有 notification_channels（nc_，integrations 统一管理），
 *   新增「用户 ↔ 渠道」绑定关系（user_notification_channels）承载本设置页。
 *
 * 纯前端演示状态，无后端交互。
 */
import { useState } from "react";
import type { CSSProperties, Dispatch, ReactNode, SetStateAction } from "react";
import type { PrototypeDef } from "@md-docs/prototypes/types";
import { AgentAvatar } from "../_shared/components";
import { NavDock, NavTopBar } from "../_shared/nav";
import type { RoleKey } from "../_shared/styles";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "../_shared/styles";

/* ----------------------------- mock 数据 ----------------------------- */

type NotifyType = "mention" | "group_stopped";

interface NotifyItem {
  id: string;
  type: NotifyType;
  title: string;
  body: string;
  team: string;
  /** 绝对时间（列表按日分组展示） */
  time: string;
  day: "今天" | "昨天" | "更早";
  read: boolean;
  sender?: { name: string; role: RoleKey };
}

const INITIAL_ITEMS: NotifyItem[] = [
  {
    id: "n1", type: "mention", title: "李四 提到了你",
    body: "@张三 未读角标的交互稿完成了，麻烦评审一下文案，确认是否随本迭代上线。",
    team: "数据平台改造", time: "10:32", day: "今天", read: false,
    sender: { name: "李四", role: "product" },
  },
  {
    id: "n2", type: "group_stopped", title: "群内 Agent 已全部停止",
    body: "团队群「数据平台改造」的 4 个 Agent（产品 / 架构 / 开发 / 测试）均已停止运行，最近任务已完成并归档。",
    team: "数据平台改造", time: "10:25", day: "今天", read: false,
  },
  {
    id: "n3", type: "mention", title: "王五 提及了所有人",
    body: "@all 今晚 22:00 联调环境升级版本，请提前保存工作，避免在升级窗口内执行长任务。",
    team: "平台工程组", time: "09:48", day: "今天", read: false,
    sender: { name: "王五", role: "developer" },
  },
  {
    id: "n4", type: "mention", title: "赵六 提到了你",
    body: "@张三 请确认 TC-102 的验收标准（连续失败重试 3 次），确认后我这边跑回归。",
    team: "数据平台改造", time: "18:12", day: "昨天", read: true,
    sender: { name: "赵六", role: "tester" },
  },
  {
    id: "n5", type: "group_stopped", title: "群内 Agent 已全部停止",
    body: "团队群「平台工程组」的 3 个 Agent 均已停止运行，最近任务「网关灰度发布」已完成。",
    team: "平台工程组", time: "16:03", day: "昨天", read: true,
  },
  {
    id: "n6", type: "mention", title: "陈七 提到了你",
    body: "@张三 存储选型对比文档已更新到产出物库，麻烦看下第三节的结论。",
    team: "平台工程组", time: "12-23 14:20", day: "更早", read: true,
    sender: { name: "陈七", role: "architect" },
  },
  {
    id: "n7", type: "group_stopped", title: "群内 Agent 已全部停止",
    body: "团队群「数据平台改造」的 4 个 Agent 均已停止运行。",
    team: "数据平台改造", time: "12-22 09:10", day: "更早", read: true,
  },
];

type ChannelType = "wecom_group_robot" | "webhook";

interface BoundChannel {
  id: string;
  type: ChannelType;
  name: string;
  /** 订阅事件 */
  events: { mention: boolean; stopped: boolean };
  /** 最近投递状态 */
  lastStatus: "ok" | "failed";
  lastError?: string;
  lastAt: string;
}

const INITIAL_CHANNELS: BoundChannel[] = [
  {
    id: "nc_1", type: "wecom_group_robot", name: "企微群机器人 · 数据平台改造群",
    events: { mention: true, stopped: true },
    lastStatus: "ok", lastAt: "10:33",
  },
  {
    id: "nc_2", type: "webhook", name: "Webhook · 运维告警",
    events: { mention: true, stopped: false },
    lastStatus: "failed", lastError: "HTTP 410 Gone — 目标地址已失效", lastAt: "昨天 18:12",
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
  dangerBg: "#FEF2F2",
  success: "#059669",
  successBg: "#ECFDF5",
};

const scopedCss = `
.nc-row { cursor: pointer; transition: background .12s ease; }
.nc-row:hover { background: ${neutral[50]} !important; }
.nc-actions { opacity: 0; transition: opacity .12s ease; }
.nc-row:hover .nc-actions { opacity: 1; }
.nc-body { display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
@keyframes nc-pop { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
.nc-modal-card { animation: nc-pop .18s cubic-bezier(.22,1,.36,1); }
.nc-type-card { transition: border-color .12s ease, background .12s ease; }
.nc-type-card:hover { border-color: ${brand.blue} !important; }
`;

/* ----------------------------- 基础 UI ----------------------------- */

function Toggle({ on, onChange, testId }: { on: boolean; onChange: (v: boolean) => void; testId?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      data-testid={testId}
      onClick={() => onChange(!on)}
      style={{
        width: 38, height: 21, borderRadius: radius.pill, border: "none", cursor: "pointer",
        backgroundColor: on ? brand.blue : neutral[300], position: "relative",
        transition: "background .15s ease", flexShrink: 0,
      }}
    >
      <span
        style={{
          position: "absolute", top: 2.5, left: on ? 19.5 : 2.5, width: 16, height: 16,
          borderRadius: "50%", background: "#FFFFFF", transition: "left .15s ease", boxShadow: shadow.sm,
        }}
      />
    </button>
  );
}

function Segmented<T extends string>({
  options, value, onChange, testIdPrefix,
}: { options: readonly T[]; value: T; onChange: (v: T) => void; testIdPrefix?: string }) {
  return (
    <span style={{ display: "inline-flex", backgroundColor: neutral[100], borderRadius: radius.md, padding: 2, gap: 2 }}>
      {options.map((opt) => {
        const active = opt === value;
        return (
          <button
            key={opt}
            type="button"
            data-testid={testIdPrefix ? `${testIdPrefix}-${opt}` : undefined}
            data-active={active ? "true" : "false"}
            onClick={() => onChange(opt)}
            style={{
              padding: "3px 12px", borderRadius: radius.sm - 2, border: "none", cursor: "pointer",
              fontSize: fontSize.sm, fontWeight: active ? 600 : 400,
              backgroundColor: active ? "#FFFFFF" : "transparent",
              color: active ? neutral[900] : neutral[500],
              boxShadow: active ? shadow.sm : "none",
              fontFamily: fontFamily.body, whiteSpace: "nowrap",
            }}
          >
            {opt}
          </button>
        );
      })}
    </span>
  );
}

function Card({ title, desc, children, style }: { title: string; desc?: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <section
      style={{
        backgroundColor: "#FFFFFF", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg,
        padding: `${space.lg}px ${space.xl}px`, ...baseFont, ...style,
      }}
    >
      <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>{title}</div>
      {desc && <div style={{ fontSize: fontSize.sm, color: neutral[500], marginTop: 2, lineHeight: 1.6 }}>{desc}</div>}
      <div style={{ marginTop: space.md }}>{children}</div>
    </section>
  );
}

function SettingRow({
  label, desc, control, divider = true,
}: { label: string; desc?: string; control: ReactNode; divider?: boolean }) {
  return (
    <div
      style={{
        display: "flex", alignItems: "center", gap: space.lg,
        padding: `${space.md}px 0`, borderBottom: divider ? `1px solid ${neutral[100]}` : "none",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[900] }}>{label}</div>
        {desc && <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2, lineHeight: 1.6 }}>{desc}</div>}
      </div>
      {control}
    </div>
  );
}

/* ----------------------------- 通知类型图标 ----------------------------- */

function PauseIcon({ size = 15, color }: { size?: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden>
      <path d="M8 5h3v14H8V5zm5 0h3v14h-3V5z" />
    </svg>
  );
}

function TypeIcon({ type, sender, size = 36 }: { type: NotifyType; sender?: { name: string; role: RoleKey }; size?: number }) {
  const isMention = type === "mention";
  const theme = isMention
    ? { bg: brand.blueBg, border: brand.blueBorder, color: brand.blue }
    : { bg: brand.amberBg, border: brand.amberBorder, color: brand.amber };
  return (
    <span style={{ position: "relative", flexShrink: 0, lineHeight: 0 }}>
      <span
        data-testid="notify-type-icon"
        data-type={type}
        style={{
          width: size, height: size, borderRadius: radius.md, backgroundColor: theme.bg,
          border: `1px solid ${theme.border}`, color: theme.color,
          display: "inline-flex", alignItems: "center", justifyContent: "center",
        }}
      >
        {isMention ? (
          <span style={{ fontSize: Math.round(size * 0.44), fontWeight: 700, lineHeight: 1 }}>@</span>
        ) : (
          <PauseIcon size={Math.round(size * 0.42)} color={theme.color} />
        )}
      </span>
      {sender && size >= 36 && (
        <span style={{ position: "absolute", right: -5, bottom: -5, borderRadius: "50%", border: "2px solid #FFFFFF", lineHeight: 0 }}>
          <AgentAvatar role={sender.role} size="sm" dot={false} initials={sender.name.slice(0, 1)} />
        </span>
      )}
    </span>
  );
}

/* ----------------------------- 页签 1：通知列表 ----------------------------- */

const TYPE_CHIPS = [
  { key: "all", label: "全部" },
  { key: "mention", label: "@提及" },
  { key: "stopped", label: "群停止" },
] as const;
type TypeFilter = (typeof TYPE_CHIPS)[number]["key"];

const TEAMS = ["全部团队", "数据平台改造", "平台工程组"] as const;
type StatusFilter = "全部" | "未读" | "已读";

function ListView({
  items, setItems,
}: { items: NotifyItem[]; setItems: Dispatch<SetStateAction<NotifyItem[]>> }) {
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [teamFilter, setTeamFilter] = useState<(typeof TEAMS)[number]>("全部团队");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("全部");

  const counts = {
    all: items.length,
    mention: items.filter((i) => i.type === "mention").length,
    stopped: items.filter((i) => i.type === "group_stopped").length,
  };

  const filtered = items.filter((i) => {
    if (typeFilter !== "all" && i.type !== (typeFilter === "mention" ? "mention" : "group_stopped")) return false;
    if (teamFilter !== "全部团队" && i.team !== teamFilter) return false;
    if (statusFilter === "未读" && i.read) return false;
    if (statusFilter === "已读" && !i.read) return false;
    return true;
  });

  const unread = items.filter((i) => !i.read).length;
  const days: ("今天" | "昨天" | "更早")[] = ["今天", "昨天", "更早"];
  const grouped = days
    .map((d) => ({ day: d, items: filtered.filter((i) => i.day === d) }))
    .filter((g) => g.items.length > 0);

  const markRead = (id: string) => setItems((prev) => prev.map((i) => (i.id === id ? { ...i, read: true } : i)));
  const remove = (id: string) => setItems((prev) => prev.filter((i) => i.id !== id));
  const markAll = () => setItems((prev) => prev.map((i) => ({ ...i, read: true })));
  const clearRead = () => setItems((prev) => prev.filter((i) => !i.read));

  const ghostBtn: CSSProperties = {
    padding: "5px 12px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`,
    backgroundColor: "#FFFFFF", color: neutral[600], fontSize: fontSize.sm, fontWeight: 500,
    cursor: "pointer", fontFamily: fontFamily.body, whiteSpace: "nowrap",
  };

  return (
    <div>
      {/* 工具栏 */}
      <div style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap", marginBottom: space.lg }}>
        {/* 类型 chips（带计数） */}
        <span style={{ display: "inline-flex", gap: space.xs }}>
          {TYPE_CHIPS.map((c) => {
            const active = typeFilter === c.key;
            return (
              <button
                key={c.key}
                type="button"
                data-testid={`nc-type-${c.key}`}
                data-active={active ? "true" : "false"}
                onClick={() => setTypeFilter(c.key)}
                style={{
                  padding: "4px 12px", borderRadius: radius.pill, cursor: "pointer",
                  fontSize: fontSize.sm, fontWeight: active ? 600 : 400,
                  border: `1px solid ${active ? brand.blueBorder : neutral[200]}`,
                  backgroundColor: active ? brand.blueBg : "#FFFFFF",
                  color: active ? brand.blue : neutral[500],
                  fontFamily: fontFamily.body, whiteSpace: "nowrap",
                }}
              >
                {c.label} {counts[c.key]}
              </button>
            );
          })}
        </span>

        {/* 团队过滤 */}
        <select
          data-testid="nc-team-filter"
          value={teamFilter}
          onChange={(e) => setTeamFilter(e.target.value as (typeof TEAMS)[number])}
          style={{
            padding: "5px 10px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`,
            backgroundColor: "#FFFFFF", color: neutral[700], fontSize: fontSize.sm,
            fontFamily: fontFamily.body, cursor: "pointer",
          }}
        >
          {TEAMS.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>

        {/* 状态过滤 */}
        <Segmented options={["全部", "未读", "已读"] as const} value={statusFilter} onChange={setStatusFilter} testIdPrefix="nc-status" />

        <span style={{ marginLeft: "auto", display: "inline-flex", gap: space.sm }}>
          <button type="button" data-testid="nc-mark-all" onClick={markAll} disabled={unread === 0} style={{ ...ghostBtn, opacity: unread === 0 ? 0.45 : 1, cursor: unread === 0 ? "default" : "pointer" }}>
            全部已读
          </button>
          <button type="button" data-testid="nc-clear-read" onClick={clearRead} style={ghostBtn}>
            清空已读
          </button>
        </span>
      </div>

      {/* 按日分组列表 */}
      {grouped.length === 0 ? (
        <div
          style={{
            backgroundColor: "#FFFFFF", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg,
            padding: space.xxl, display: "flex", flexDirection: "column", alignItems: "center", gap: space.sm, textAlign: "center",
          }}
        >
          <span style={{ width: 52, height: 52, borderRadius: "50%", backgroundColor: neutral[100], display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 22, color: neutral[300] }}>✕</span>
          <span style={{ fontSize: fontSize.md, color: neutral[500], fontWeight: 500 }}>没有匹配的通知</span>
          <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>试试调整过滤条件，或等待新的 @提及 / 群停止事件</span>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: space.lg }}>
          {grouped.map((g) => (
            <div key={g.day}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm, marginBottom: space.sm }}>
                <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700] }}>{g.day}</span>
                <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>{g.items.length} 条</span>
                <span style={{ flex: 1, height: 1, backgroundColor: neutral[100] }} />
              </div>
              <div style={{ backgroundColor: "#FFFFFF", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg, overflow: "hidden" }}>
                {g.items.map((item, idx) => (
                  <div
                    key={item.id}
                    className="nc-row"
                    data-testid="nc-item"
                    data-id={item.id}
                    data-read={item.read ? "true" : "false"}
                    onClick={() => markRead(item.id)}
                    title="点击标记已读并跳转到对应群聊（演示）"
                    style={{
                      display: "flex", gap: space.md, padding: `${space.md}px ${space.lg}px`,
                      borderBottom: idx < g.items.length - 1 ? `1px solid ${neutral[100]}` : "none",
                      backgroundColor: item.read ? neutral[50] : "#FFFFFF",
                    }}
                  >
                    <TypeIcon type={item.type} sender={item.sender} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                        <span style={{ fontSize: fontSize.md, fontWeight: item.read ? 500 : 600, color: item.read ? neutral[500] : neutral[900], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {item.title}
                        </span>
                        <span
                          style={{
                            fontSize: fontSize.xs, padding: "0 6px", borderRadius: radius.pill, flexShrink: 0,
                            backgroundColor: item.type === "mention" ? brand.blueBg : brand.amberBg,
                            color: item.type === "mention" ? brand.blue : brand.amber,
                            border: `1px solid ${item.type === "mention" ? brand.blueBorder : brand.amberBorder}`,
                          }}
                        >
                          {item.type === "mention" ? "@提及" : "群停止"}
                        </span>
                        <span style={{ marginLeft: "auto", fontSize: fontSize.xs, color: neutral[400], flexShrink: 0 }}>{item.time}</span>
                      </div>
                      <div className="nc-body" style={{ marginTop: 3, fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.5 }}>
                        {item.body}
                      </div>
                      <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: space.sm }}>
                        <span style={{ display: "inline-flex", alignItems: "center", padding: "1px 8px", borderRadius: radius.pill, backgroundColor: neutral[100], color: neutral[500], fontSize: fontSize.xs, lineHeight: 1.6 }}>
                          {item.team}
                        </span>
                        {!item.read && (
                          <span data-testid="nc-unread-dot" aria-label="未读" style={{ width: 7, height: 7, borderRadius: "50%", backgroundColor: brand.blue, flexShrink: 0 }} />
                        )}
                      </div>
                    </div>
                    {/* hover 行操作 */}
                    <span className="nc-actions" style={{ display: "inline-flex", alignItems: "center", gap: space.xs, alignSelf: "center", flexShrink: 0 }}>
                      {!item.read && (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); markRead(item.id); }}
                          style={{ ...ghostBtn, padding: "3px 10px" }}
                        >
                          标为已读
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="nc-item-delete"
                        onClick={(e) => { e.stopPropagation(); remove(item.id); }}
                        style={{ ...ghostBtn, padding: "3px 10px", color: brand.danger }}
                      >
                        删除
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ----------------------------- 页签 2：通知设置 ----------------------------- */

const CHANNEL_TYPE_META: Record<ChannelType, { label: string; desc: string; icon: ReactNode }> = {
  wecom_group_robot: {
    label: "企微群机器人",
    desc: "在企微群中添加机器人，把通知推送到群里",
    icon: (
      <span aria-hidden style={{ width: 34, height: 34, borderRadius: radius.md, backgroundColor: brand.successBg, color: brand.success, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 16, fontWeight: 700, flexShrink: 0 }}>
        企
      </span>
    ),
  },
  webhook: {
    label: "Webhook",
    desc: "推送到自定义 HTTP 接口（POST JSON）",
    icon: (
      <span aria-hidden style={{ width: 34, height: 34, borderRadius: radius.md, backgroundColor: brand.blueBg, color: brand.blue, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 700, flexShrink: 0 }}>
        Hook
      </span>
    ),
  },
};

function ChannelRow({
  channel, onUnbind, onToggleEvent,
}: { channel: BoundChannel; onUnbind: (id: string) => void; onToggleEvent: (id: string, ev: "mention" | "stopped") => void }) {
  const meta = CHANNEL_TYPE_META[channel.type];
  const failed = channel.lastStatus === "failed";
  return (
    <div
      data-testid="nc-channel-row"
      style={{ display: "flex", alignItems: "center", gap: space.md, padding: `${space.md}px 0`, borderBottom: `1px solid ${neutral[100]}` }}
    >
      {meta.icon}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
          <span style={{ fontSize: fontSize.md, fontWeight: 500, color: neutral[900], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{channel.name}</span>
          <span
            style={{
              display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.xs, flexShrink: 0,
              color: failed ? brand.danger : brand.success,
              backgroundColor: failed ? brand.dangerBg : brand.successBg,
              padding: "1px 8px", borderRadius: radius.pill,
            }}
            title={failed ? channel.lastError : "最近投递成功"}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", backgroundColor: failed ? brand.danger : brand.success }} />
            {failed ? "投递失败" : "投递正常"}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: space.sm, marginTop: 5, flexWrap: "wrap" }}>
          <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>订阅事件</span>
          {([["mention", "@提及"], ["stopped", "群停止"]] as const).map(([ev, label]) => {
            const on = channel.events[ev === "mention" ? "mention" : "stopped"];
            return (
              <button
                key={ev}
                type="button"
                data-testid={`nc-channel-event-${channel.id}-${ev}`}
                data-on={on ? "true" : "false"}
                onClick={() => onToggleEvent(channel.id, ev)}
                style={{
                  padding: "1px 10px", borderRadius: radius.pill, cursor: "pointer", fontSize: fontSize.xs,
                  border: `1px solid ${on ? brand.blueBorder : neutral[200]}`,
                  backgroundColor: on ? brand.blueBg : "#FFFFFF",
                  color: on ? brand.blue : neutral[400],
                  fontFamily: fontFamily.body,
                }}
              >
                {on ? "✓ " : ""}{label}
              </button>
            );
          })}
          <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
            最近投递 {channel.lastAt}{failed && channel.lastError ? ` · ${channel.lastError}` : ""}
          </span>
          {failed && (
            <button type="button" style={{ border: "none", background: "none", padding: 0, color: brand.blue, fontSize: fontSize.xs, cursor: "pointer", fontFamily: fontFamily.body }}>
              重试
            </button>
          )}
        </div>
      </div>
      <span style={{ display: "inline-flex", gap: space.xs, flexShrink: 0 }}>
        <button type="button" style={{ padding: "4px 10px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "#FFFFFF", color: neutral[600], fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body }}>
          测试
        </button>
        <button
          type="button"
          data-testid={`nc-channel-unbind-${channel.id}`}
          onClick={() => onUnbind(channel.id)}
          style={{ padding: "4px 10px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "#FFFFFF", color: brand.danger, fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body }}
        >
          解绑
        </button>
      </span>
    </div>
  );
}

function BindModal({
  type, setType, onClose, onConfirm,
}: {
  type: ChannelType;
  setType: (t: ChannelType) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [name, setName] = useState(type === "wecom_group_robot" ? "企微群机器人 · 新群" : "Webhook · 新渠道");
  const [events, setEvents] = useState({ mention: true, stopped: true });
  const inputStyle: CSSProperties = {
    width: "100%", boxSizing: "border-box", padding: "7px 10px", borderRadius: radius.md,
    border: `1px solid ${neutral[200]}`, fontSize: fontSize.sm, color: neutral[900],
    fontFamily: fontFamily.body, backgroundColor: "#FFFFFF",
  };
  const labelStyle: CSSProperties = { display: "block", fontSize: fontSize.sm, fontWeight: 500, color: neutral[700], marginBottom: 4 };

  return (
    <>
      <div onClick={onClose} style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)", zIndex: 70 }} />
      <div
        className="nc-modal-card"
        data-testid="nc-bind-modal"
        role="dialog"
        aria-label="绑定通知渠道"
        style={{
          position: "absolute", left: "50%", top: 96, transform: "translateX(-50%)", width: 460, maxWidth: "calc(100% - 48px)",
          zIndex: 71, backgroundColor: "#FFFFFF", borderRadius: radius.lg, boxShadow: shadow.lg,
          border: `1px solid ${neutral[200]}`, ...baseFont, maxHeight: "calc(100% - 140px)", overflowY: "auto",
        }}
      >
        {/* 头部 */}
        <div style={{ display: "flex", alignItems: "center", padding: `${space.lg}px ${space.xl}px`, borderBottom: `1px solid ${neutral[100]}` }}>
          <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>绑定通知渠道</span>
          <button
            type="button" aria-label="关闭" onClick={onClose}
            style={{ marginLeft: "auto", width: 26, height: 26, borderRadius: radius.sm, border: "none", background: "none", color: neutral[400], fontSize: 14, cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: `${space.lg}px ${space.xl}px`, display: "flex", flexDirection: "column", gap: space.lg }}>
          {/* 渠道类型 */}
          <div>
            <span style={labelStyle}>渠道类型</span>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: space.sm }}>
              {(Object.keys(CHANNEL_TYPE_META) as ChannelType[]).map((t) => {
                const meta = CHANNEL_TYPE_META[t];
                const active = type === t;
                return (
                  <button
                    key={t}
                    type="button"
                    data-testid={`nc-bind-type-${t}`}
                    data-active={active ? "true" : "false"}
                    className="nc-type-card"
                    onClick={() => { setType(t); setName(t === "wecom_group_robot" ? "企微群机器人 · 新群" : "Webhook · 新渠道"); }}
                    style={{
                      display: "flex", alignItems: "center", gap: space.sm, padding: space.md,
                      borderRadius: radius.md, cursor: "pointer", textAlign: "left",
                      border: `1.5px solid ${active ? brand.blue : neutral[200]}`,
                      backgroundColor: active ? brand.blueBg : "#FFFFFF",
                    }}
                  >
                    {meta.icon}
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: fontSize.sm, fontWeight: 600, color: active ? brand.blue : neutral[900] }}>{meta.label}</span>
                      <span style={{ display: "block", fontSize: fontSize.xs, color: neutral[500], marginTop: 1, lineHeight: 1.5 }}>{meta.desc}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 渠道名称 */}
          <div>
            <label style={labelStyle}>渠道名称</label>
            <input data-testid="nc-bind-name" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
          </div>

          {/* 类型相关配置 */}
          {type === "wecom_group_robot" ? (
            <div>
              <label style={labelStyle}>机器人 Webhook 地址</label>
              <input defaultValue="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=****" style={{ ...inputStyle, fontFamily: fontFamily.mono, fontSize: fontSize.xs }} />
              <div style={{ fontSize: fontSize.xs, color: neutral[400], marginTop: 4 }}>在企微群 → 群机器人 → 添加机器人 后复制 Webhook 地址</div>
            </div>
          ) : (
            <>
              <div>
                <label style={labelStyle}>请求 URL</label>
                <input data-testid="nc-bind-url" defaultValue="https://ops.example.com/hooks/vteam" style={{ ...inputStyle, fontFamily: fontFamily.mono, fontSize: fontSize.xs }} />
              </div>
              <div>
                <label style={labelStyle}>加签密钥（可选）</label>
                <input defaultValue="" placeholder="留空则不加签" style={{ ...inputStyle, fontFamily: fontFamily.mono, fontSize: fontSize.xs }} />
              </div>
            </>
          )}

          {/* 订阅事件 */}
          <div>
            <span style={labelStyle}>订阅事件</span>
            <div style={{ display: "flex", gap: space.lg }}>
              {([["mention", "有人 @我 / @所有人"], ["stopped", "群内 Agent 全部停止"]] as const).map(([ev, label]) => (
                <label key={ev} style={{ display: "inline-flex", alignItems: "center", gap: space.sm, fontSize: fontSize.sm, color: neutral[700], cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    data-testid={`nc-bind-event-${ev}`}
                    checked={events[ev === "mention" ? "mention" : "stopped"]}
                    onChange={(e) => setEvents((prev) => ({ ...prev, [ev === "mention" ? "mention" : "stopped"]: e.target.checked }))}
                    style={{ accentColor: brand.blue, width: 15, height: 15 }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        </div>

        {/* 底部操作 */}
        <div style={{ display: "flex", alignItems: "center", gap: space.sm, padding: `${space.md}px ${space.xl}px`, borderTop: `1px solid ${neutral[100]}`, backgroundColor: neutral[50], borderRadius: `0 0 ${radius.lg}px ${radius.lg}px` }}>
          <button type="button" style={{ padding: "6px 14px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "#FFFFFF", color: neutral[600], fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body }}>
            测试发送
          </button>
          <span style={{ marginLeft: "auto", display: "inline-flex", gap: space.sm }}>
            <button type="button" onClick={onClose} style={{ padding: "6px 14px", borderRadius: radius.md, border: `1px solid ${neutral[200]}`, backgroundColor: "#FFFFFF", color: neutral[600], fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body }}>
              取消
            </button>
            <button
              type="button"
              data-testid="nc-bind-confirm"
              onClick={onConfirm}
              style={{ padding: "6px 16px", borderRadius: radius.md, border: "none", backgroundColor: brand.blue, color: "#FFFFFF", fontSize: fontSize.sm, fontWeight: 600, cursor: "pointer", fontFamily: fontFamily.body }}
            >
              绑定
            </button>
          </span>
        </div>
      </div>
    </>
  );
}

function SettingsView() {
  const [toggles, setToggles] = useState({ mentionMe: true, mentionAll: true, groupStopped: true, quiet: false });
  const [channels, setChannels] = useState<BoundChannel[]>(INITIAL_CHANNELS);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalType, setModalType] = useState<ChannelType>("wecom_group_robot");

  const setToggle = (key: keyof typeof toggles) => (v: boolean) => setToggles((prev) => ({ ...prev, [key]: v }));
  const unbind = (id: string) => setChannels((prev) => prev.filter((c) => c.id !== id));
  const toggleEvent = (id: string, ev: "mention" | "stopped") =>
    setChannels((prev) => prev.map((c) => (c.id === id ? { ...c, events: { ...c.events, [ev]: !c.events[ev] } } : c)));
  const confirmBind = () => {
    setChannels((prev) => [
      ...prev,
      {
        id: `nc_${prev.length + 1}`,
        type: modalType,
        name: modalType === "wecom_group_robot" ? "企微群机器人 · 新群" : "Webhook · 新渠道",
        events: { mention: true, stopped: true },
        lastStatus: "ok",
        lastAt: "刚刚",
      },
    ]);
    setModalOpen(false);
  };

  return (
    <div style={{ maxWidth: 760, display: "flex", flexDirection: "column", gap: space.lg, position: "relative" }}>
      {/* 通知开关 */}
      <Card title="通知开关" desc="控制哪些事件生成站内通知（顶栏铃铛 + 通知中心）">
        <SettingRow
          label="有人 @我 时提醒"
          desc="群聊 / 私聊中 Agent 或成员 @你 时，实时生成通知"
          control={<Toggle on={toggles.mentionMe} onChange={setToggle("mentionMe")} testId="nc-toggle-mention" />}
        />
        <SettingRow
          label="@所有人 广播也提醒"
          desc="群内有人 @all 时，通知团队内全部人类成员"
          control={<Toggle on={toggles.mentionAll} onChange={setToggle("mentionAll")} testId="nc-toggle-mention-all" />}
        />
        <SettingRow
          label="群内 Agent 全部停止时提醒"
          desc="团队群内全部 Agent 停止运行时通知一次；Agent 恢复运行后重新计数（状态翻转不重复推送）"
          control={<Toggle on={toggles.groupStopped} onChange={setToggle("groupStopped")} testId="nc-toggle-stopped" />}
        />
        <SettingRow
          label="免打扰时段"
          desc={toggles.quiet ? "免打扰时段内的通知聚合，次日早晨统一推送" : "开启后，时段内的通知聚合到次日早晨统一推送"}
          divider={false}
          control={
            <span style={{ display: "inline-flex", alignItems: "center", gap: space.sm }}>
              {toggles.quiet && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.sm, color: neutral[600] }}>
                  <select defaultValue="22:00" style={{ padding: "3px 6px", borderRadius: radius.sm, border: `1px solid ${neutral[200]}`, fontSize: fontSize.sm, fontFamily: fontFamily.body, color: neutral[700] }}>
                    {["20:00", "21:00", "22:00", "23:00"].map((t) => <option key={t}>{t}</option>)}
                  </select>
                  –
                  <select defaultValue="08:00" style={{ padding: "3px 6px", borderRadius: radius.sm, border: `1px solid ${neutral[200]}`, fontSize: fontSize.sm, fontFamily: fontFamily.body, color: neutral[700] }}>
                    {["07:00", "08:00", "09:00"].map((t) => <option key={t}>{t}</option>)}
                  </select>
                </span>
              )}
              <Toggle on={toggles.quiet} onChange={setToggle("quiet")} testId="nc-toggle-quiet" />
            </span>
          }
        />
      </Card>

      {/* 通知渠道绑定 */}
      <Card
        title="通知渠道"
        desc="除站内铃铛外，把全局通知同步推送到外部 IM / Webhook。渠道实体由「集成」页统一管理，此处绑定到你的全局通知。"
      >
        {channels.length === 0 ? (
          <div style={{ padding: `${space.lg}px 0`, textAlign: "center", color: neutral[400], fontSize: fontSize.sm }}>
            还没有绑定渠道 —— 绑定后 @提及 与 群停止 通知会同步推送到外部
          </div>
        ) : (
          channels.map((c) => <ChannelRow key={c.id} channel={c} onUnbind={unbind} onToggleEvent={toggleEvent} />)
        )}
        <div style={{ paddingTop: space.md }}>
          <button
            type="button"
            data-testid="nc-bind-open"
            onClick={() => setModalOpen(true)}
            style={{
              display: "inline-flex", alignItems: "center", gap: space.xs, padding: "6px 14px",
              borderRadius: radius.md, border: `1px dashed ${brand.blueBorder}`, backgroundColor: brand.blueBg,
              color: brand.blue, fontSize: fontSize.sm, fontWeight: 500, cursor: "pointer", fontFamily: fontFamily.body,
            }}
          >
            ＋ 绑定渠道
          </button>
        </div>
      </Card>

      {/* 保存 */}
      <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
        <button
          type="button"
          style={{ padding: "7px 20px", borderRadius: radius.md, border: "none", backgroundColor: brand.blue, color: "#FFFFFF", fontSize: fontSize.md, fontWeight: 600, cursor: "pointer", fontFamily: fontFamily.body }}
        >
          保存设置
        </button>
        <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>原型演示：交互为展示态，不会真实保存</span>
      </div>

      {modalOpen && (
        <BindModal type={modalType} setType={setModalType} onClose={() => setModalOpen(false)} onConfirm={confirmBind} />
      )}
    </div>
  );
}

/* ----------------------------- 页面主体 ----------------------------- */

function NotificationCenter() {
  const [tab, setTab] = useState<"list" | "settings">("list");
  const [items, setItems] = useState<NotifyItem[]>(INITIAL_ITEMS);
  const unread = items.filter((i) => !i.read).length;

  return (
    <div data-testid="notification-center-root" style={{ height: "100%", minHeight: 720, position: "relative", backgroundColor: neutral[50], ...baseFont }}>
      <style>{scopedCss}</style>
      <NavTopBar breadcrumb={["Agent 协作平台", "通知中心"]} userName="张三" userRole="项目管理员" />

      {/* 内容区（左侧避让 Dock） */}
      <div style={{ position: "absolute", left: 0, right: 0, top: 60, bottom: 0, display: "flex", paddingLeft: 76, overflow: "hidden" }}>
        <div style={{ flex: 1, minWidth: 0, overflowY: "auto", borderLeft: `1px solid ${neutral[200]}` }}>
          <div style={{ padding: `${space.xl}px ${space.xxl}px`, maxWidth: 1040 }}>
            {/* 页头 */}
            <div style={{ display: "flex", alignItems: "flex-end", gap: space.md, marginBottom: space.lg }}>
              <div>
                <h1 style={{ margin: 0, fontSize: fontSize.xxl, fontWeight: 600, color: neutral[900], fontFamily: fontFamily.display }}>通知中心</h1>
                <div style={{ fontSize: fontSize.sm, color: neutral[500], marginTop: 4 }}>
                  汇总 @提及 与群状态通知{unread > 0 && <span style={{ color: brand.blue, fontWeight: 600 }}> · {unread} 条未读</span>}，点击条目跳转对应群聊
                </div>
              </div>
            </div>

            {/* 页签 */}
            <div style={{ display: "flex", gap: space.xl, borderBottom: `1px solid ${neutral[200]}`, marginBottom: space.lg }}>
              {([["list", "通知列表"], ["settings", "通知设置"]] as const).map(([key, label]) => {
                const active = tab === key;
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`nc-tab-${key}`}
                    data-active={active ? "true" : "false"}
                    onClick={() => setTab(key)}
                    style={{
                      padding: `${space.sm}px 2px`, border: "none", background: "none", cursor: "pointer",
                      fontSize: fontSize.md, fontWeight: active ? 600 : 400,
                      color: active ? brand.blue : neutral[500],
                      borderBottom: `2px solid ${active ? brand.blue : "transparent"}`,
                      marginBottom: -1, fontFamily: fontFamily.body,
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {tab === "list" ? <ListView items={items} setItems={setItems} /> : <SettingsView />}
          </div>
        </div>
      </div>

      <NavDock activeKey="messages" projectName="Agent 协作平台" />
    </div>
  );
}

const def: PrototypeDef = {
  meta: {
    id: "notification-center",
    name: "全局通知-通知中心",
    group: "全局通知",
    description: "通知中心页：通知列表（过滤/分组/批量已读）+ 通知设置（开关、免打扰、绑定通知渠道：企微群机器人 / Webhook）",
    device: "desktop",
  },
  Component: NotificationCenter,
};

export default def;
