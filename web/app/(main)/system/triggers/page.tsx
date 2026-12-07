"use client";

/**
 * /system/triggers — 触发器列表 / 管理页（可读性优化 + 周期定时任务）
 * =============================================================
 * - 顶部「触发机制说明」用四种人话分类解释平台到底有哪几种触发方式：
 *   一次性定时 / 周期定时 / 条件触发 / 系统自动（事件为预留空态）。
 *   Tab 按机制分类，而非后端 kind 字符串；跨 kind 的分类走客户端过滤。
 * - 数据源：GET /api/v1/triggers；display 为服务端批量富化后的人类可读展示，
 *   含 mechanism / mechanismLabel / scheduleText / creatorLabel / recipientLabel /
 *   recipientChannel / repeatText。行与详情只用这些字段，raw id 收进详情的
 *   「技术信息」折叠区（默认收起），不再出现在主视图。
 * - 新建：POST /api/v1/hooks（HooksController），一次性或每天 / 每周 / 每 N 小时
 *   唤醒指定 Agent 席位；创建后 invalidate ["triggers"]。
 * - 取消：DELETE /triggers/:id（服务端同步取消配对 hook，防止 reconciler 重挂）。
 * - 成员 team-scope：成员须先选团队才查列表；新建对话框同样限定团队内席位。
 * - 实时：useRealtimeEvents + 15s refetchInterval 兜底。
 * - 铁律（T15）：无 fixed / 100vh / 100vw；PageWindow flex 容器。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { useRealtimeEvents } from "@/hooks/use-realtime";
import { teamsApi, type TeamDto, type TeamMemberDto } from "@/src/api/teams";
import { hooksApi, type CreatedHook } from "@/src/api/hooks";
import {
  ConfirmDialog,
  EmptyState,
  PageWindow,
  Pagination,
  SegmentedTabs,
} from "@/src/components/ui";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ------------------------------ API 数据模型 ------------------------------ */

/** 触发机制（人话分类；服务端 display.mechanism 优先，老服务端按 kind 推断）。 */
type Mechanism = "once" | "repeat" | "condition" | "system";

/** GET /triggers 条目（对齐 todo-22 契约；source 为服务端派生，只读）。 */
interface TriggerDisplay {
  scopeLabel: string;
  scopeTeam: string | null;
  ownerLabel: string;
  taskLabel: string | null;
  description: string;
  /** 以下为展示富化新增字段；老服务端缺席时按 kind 推断，不崩。 */
  mechanism?: Mechanism;
  mechanismLabel?: string;
  scheduleText?: string;
  creatorLabel?: string;
  recipientLabel?: string;
  recipientChannel?: string | null;
  repeatText?: string | null;
  /** 详情用完整内容（列表的 description 是截断版；老服务端缺失时回退）。 */
  descriptionFull?: string;
}

interface TriggerItem {
  id: string;
  kind: string;
  status: "pending" | "firing" | "fired" | "cancelled" | "failed";
  dueAt: string | null;
  nextFireAt: string | null;
  scopeType: string | null;
  scopeId: string | null;
  ownerInstanceId: string | null;
  fireCount: number;
  skipReason: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: string;
  source: "system" | "agent";
  /** 服务端批量解析的人类可读展示（缺失时回退 raw id，老服务端兼容）。 */
  display?: TriggerDisplay;
}

/** 范围的人话展示（团队维度时 scopeTeam 与 scopeLabel 同名，去掉重复）。 */
function scopeTextOf(item: TriggerItem): string {
  const d = item.display;
  if (d) {
    if (d.scopeTeam && d.scopeLabel && d.scopeTeam !== d.scopeLabel) {
      return `${d.scopeTeam} · ${d.scopeLabel}`;
    }
    return d.scopeLabel || d.scopeTeam || "全局";
  }
  return item.scopeType && item.scopeId
    ? `${item.scopeType}/${item.scopeId}`
    : "全局";
}

function ownerTextOf(item: TriggerItem): string {
  return item.display?.ownerLabel ?? item.ownerInstanceId ?? "—";
}

const MECHANISM_LABEL: Record<Mechanism, string> = {
  once: "一次性定时",
  repeat: "周期定时",
  condition: "条件触发",
  system: "系统自动",
};

function mechanismOf(item: TriggerItem): Mechanism {
  const m = item.display?.mechanism;
  if (m === "once" || m === "repeat" || m === "condition" || m === "system") {
    return m;
  }
  if (item.kind === "hook_fire") return "once";
  if (item.kind === "hook_poll" || item.kind === "session_idle_scan") {
    return "condition";
  }
  return "system";
}

function mechanismLabelOf(item: TriggerItem): string {
  return item.display?.mechanismLabel ?? MECHANISM_LABEL[mechanismOf(item)];
}

/** 触发后消息发给谁（服务端解析后的席位名；老服务端回退归属名）。 */
function recipientTextOf(item: TriggerItem): string {
  return item.display?.recipientLabel ?? ownerTextOf(item);
}

/** GET /triggers 分页响应。 */
interface TriggersResponse {
  items: TriggerItem[];
  total: number;
  page: number;
  pageSize: number;
}

/* ------------------------------ 筛选 Tab ------------------------------ */

/** 机制 Tab：按人话分类，不再暴露 hook_fire / hook_poll 等内部 kind。 */
type KindTab = "" | Mechanism | "event";

const MECHANISM_TABS: { key: KindTab; label: string; icon: string }[] = [
  { key: "", label: "全部", icon: "◷" },
  { key: "once", label: "一次性定时", icon: "◔" },
  { key: "repeat", label: "周期定时", icon: "↻" },
  { key: "condition", label: "条件触发", icon: "◑" },
  { key: "system", label: "系统自动", icon: "⬡" },
  { key: "event", label: "事件（预留）", icon: "◈" },
];

/** source 筛选：后端无 source 参数，system/agent 走客户端过滤（见文件头）。 */
type SourceFilter = "" | "system" | "agent";

const SOURCE_TABS: { key: SourceFilter; label: string; icon: string }[] = [
  { key: "", label: "全部", icon: "◎" },
  { key: "system", label: "系统", icon: "⬡" },
  { key: "agent", label: "Agent", icon: "○" },
];

/** kind → 中文标签（未知 kind 原样展示，不崩）。 */
const KIND_LABEL: Record<string, string> = {
  receipt_nudge: "催办",
  review_round_timeout: "评审超时",
  progression_patrol: "进度巡检",
  session_idle_scan: "空闲扫描",
  hook_fire: "定时",
  hook_poll: "条件",
  memory_maintenance: "记忆整理",
};

/** kind → 徽章配色（对齐 tokens 语义色系；字面量与 memories 页 LEVEL_META 同式）。 */
const KIND_META: Record<string, { color: string; bg: string; border: string }> =
  {
    receipt_nudge: {
      color: "#0D9488",
      bg: "var(--color-accent-soft)",
      border: "rgba(13,148,136,0.22)",
    },
    review_round_timeout: {
      color: "#7C3AED",
      bg: "rgba(124,58,237,0.10)",
      border: "rgba(124,58,237,0.22)",
    },
    progression_patrol: {
      color: "#0284C7",
      bg: "rgba(2,132,199,0.10)",
      border: "rgba(2,132,199,0.22)",
    },
    session_idle_scan: {
      color: "#D97706",
      bg: "rgba(251,191,36,0.12)",
      border: "rgba(251,191,36,0.32)",
    },
    hook_fire: {
      color: "var(--color-success-text)",
      bg: "rgba(16,185,129,0.10)",
      border: "rgba(16,185,129,0.28)",
    },
    hook_poll: {
      color: "#6D28D9",
      bg: "rgba(124,58,237,0.10)",
      border: "rgba(124,58,237,0.22)",
    },
    memory_maintenance: {
      color: "var(--color-warn-text)",
      bg: "rgba(217,119,6,0.10)",
      border: "rgba(217,119,6,0.22)",
    },
  };

const KIND_META_FALLBACK = {
  color: neutral[500],
  bg: neutral[100],
  border: neutral[200],
};

/** 行标题：display.description（人话，单行省略）；description 缺失回退「范围 — 类型标签」。永不以 id 为标题。 */
/**
 * 行标题：`<归属/范围> · <类型>` 的一行摘要。
 *
 * 修复（视觉优化清单 AES-15）：此前直接返回 `display.description`，而卡片下方
 * 「描述」位又渲染同一个字段 —— 同一段话在同一张卡里出现两次，每卡多占 20px，
 * 看起来像渲染 bug。现在标题只用结构化摘要（范围 + 类型 + 归属），长描述只留在描述位。
 */
function rowTitleOf(item: TriggerItem): string {
  // 机制已由左侧徽章表达，标题聚焦「何时 → 谁」，避免同一词出现两遍。
  const when = item.display?.scheduleText ?? formatDue(item, Date.now());
  const who = recipientTextOf(item);
  return [when, who].filter(Boolean).join(" · ");
}

/** status → 中文 + 配色（共享 StatusBadge 只支持任务四态，故本页用同式本地徽章）。 */
const STATUS_META: Record<
  TriggerItem["status"],
  { label: string; color: string; bg: string; border: string }
> = {
  pending: {
    label: "待触发",
    color: "#0D9488",
    bg: "var(--color-accent-soft)",
    border: "rgba(13,148,136,0.22)",
  },
  firing: {
    label: "触发中",
    color: "#0284C7",
    bg: "rgba(2,132,199,0.10)",
    border: "rgba(2,132,199,0.22)",
  },
  fired: {
    label: "已触发",
    color: "var(--color-success-text)",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.28)",
  },
  cancelled: {
    label: "已取消",
    color: neutral[500],
    bg: neutral[100],
    border: neutral[200],
  },
  failed: {
    label: "失败",
    color: "var(--color-danger-text)",
    bg: "var(--color-danger-soft)",
    border: "rgba(239,68,68,0.22)",
  },
};

/** source → 中文 + 配色（服务端派生值，本页只读展示）。 */
const SOURCE_META: Record<
  TriggerItem["source"],
  { label: string; color: string; bg: string; border: string }
> = {
  system: {
    label: "系统",
    color: "#7C3AED",
    bg: "rgba(124,58,237,0.10)",
    border: "rgba(124,58,237,0.22)",
  },
  agent: {
    label: "Agent",
    color: "#0D9488",
    bg: "var(--color-accent-soft)",
    border: "rgba(13,148,136,0.22)",
  },
};

/* ------------------------------ 时间展示 ------------------------------ */

/** 到期/下次触发的人性化文案（pending/firing 才算倒计时；终态直接给结论）。 */
function formatDue(item: TriggerItem, now: number): string {
  if (item.status === "fired") return "已触发";
  if (item.status === "cancelled") return "已取消";
  if (item.status === "failed") return "触发失败";
  const ref = item.nextFireAt ?? item.dueAt;
  if (!ref) return "时间未知";
  const target = new Date(ref).getTime();
  if (Number.isNaN(target)) return "时间未知";
  const diffMs = target - now;
  const abs = Math.abs(diffMs);
  const mins = Math.floor(abs / 60000);
  const span =
    mins < 1
      ? "不到1分钟"
      : mins < 60
        ? `${mins}分钟`
        : `${Math.floor(mins / 60)}h${mins % 60 === 0 ? "" : `${mins % 60}m`}`;
  if (diffMs >= 0) return `还有 ${span}`;
  return `已到期 ${span}`;
}

/** 绝对时刻的人话格式（详情里配合 display.scheduleText 一起看）。 */
function formatAbsolute(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false });
}

/* ------------------------------ 行 hover CSS ------------------------------ */

const rowCss = `
.trig-row { transition: border-color .15s ease, background-color .15s ease; }
.trig-row:hover { background-color: var(--color-neutral-50); }
`;

/* ------------------------------ 详情抽屉 ------------------------------ */

/** 单条信息行（详情抽屉复用）。 */
function DetailRow({
  label,
  value,
  testid,
}: {
  label: string;
  value: string;
  testid?: string;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
      <span
        style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700] }}
      >
        {label}
      </span>
      <span
        {...(testid ? { "data-testid": testid } : {})}
        style={{
          fontSize: fontSize.sm,
          color: neutral[800],
          wordBreak: "break-all",
          whiteSpace: "pre-wrap",
          padding: `${space.sm}px ${space.md}px`,
          borderRadius: radius.md,
          backgroundColor: neutral[50],
          border: `1px solid ${neutral[200]}`,
        }}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * 详情抽屉：按「怎么触发 → 谁设置的 → 发给谁 → 做什么 → 执行情况」五组叙述，
 * 全部使用服务端解析后的名称/人话时间；raw id 收进底部「技术信息」折叠区。
 */
function TriggerDetailDrawer({
  item,
  onClose,
}: {
  item: TriggerItem;
  onClose: () => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const kindMeta = KIND_META[item.kind] ?? KIND_META_FALLBACK;
  const statusMeta = STATUS_META[item.status];
  const sourceMeta = SOURCE_META[item.source];
  const mech = mechanismLabelOf(item);
  const schedule = item.display?.scheduleText ?? formatDue(item, Date.now());
  const recipient = recipientTextOf(item);

  const blocks: {
    title: string;
    icon: string;
    rows: { label: string; value: string; testid?: string }[];
  }[] = [
    {
      title: "怎么触发的",
      icon: "◷",
      rows: [
        { label: "触发方式", value: mech },
        { label: "触发时间", value: schedule, testid: "trigger-detail-when" },
        {
          label: "重复规则",
          value: item.display?.repeatText ?? "仅触发一次",
          testid: "trigger-detail-repeat",
        },
        {
          label: "到期 / 下次触发（绝对时间）",
          value: `${formatAbsolute(item.dueAt)} / ${formatAbsolute(item.nextFireAt)}`,
        },
      ],
    },
    {
      title: "谁设置的",
      icon: "◎",
      rows: [
        {
          label: "创建者",
          value: item.display?.creatorLabel ?? "系统",
          testid: "trigger-detail-creator",
        },
        { label: "来源", value: sourceMeta.label },
      ],
    },
    {
      title: "发给谁",
      icon: "➤",
      rows: [
        {
          label: "目标席位",
          value: recipient,
          testid: "trigger-detail-recipient",
        },
        { label: "投递群聊", value: item.display?.recipientChannel ?? "—" },
        { label: "范围", value: scopeTextOf(item) },
        ...(item.display?.taskLabel
          ? [{ label: "关联任务", value: item.display.taskLabel }]
          : []),
      ],
    },
    {
      title: "做什么",
      icon: "✎",
      rows: [
        {
          label: "内容",
          // 详情显示全文：列表的 description 被服务端截断到 120 字（长唤醒词会撑爆列表行）。
          value: item.display?.descriptionFull ?? item.display?.description ?? "—",
          testid: "trigger-detail-desc",
        },
      ],
    },
    {
      title: "执行情况",
      icon: "◈",
      rows: [
        {
          label: "当前状态",
          value: statusMeta.label,
          testid: "trigger-detail-status",
        },
        {
          label: "已触发 / 尝试次数",
          value: `${item.fireCount} / ${item.attempts}`,
        },
        {
          label: item.status === "cancelled" ? "取消原因" : "未触发原因",
          value:
            item.skipReason ??
            (item.status === "cancelled"
              ? "未记录（历史数据，当时未写入取消原因）"
              : "—"),
          testid: "trigger-detail-skip-reason",
        },
        {
          label: "上次错误",
          value: item.lastError ?? "—",
          testid: "trigger-detail-last-error",
        },
        { label: "创建时间", value: formatAbsolute(item.createdAt) },
      ],
    },
  ];

  return (
    <div
      data-testid="trigger-detail-drawer"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 40,
        display: "flex",
        justifyContent: "flex-end",
        ...baseFont,
      }}
    >
      <div
        aria-hidden
        onClick={onClose}
        style={{ flex: 1, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      <div
        style={{
          width: 460,
          maxWidth: "92%",
          backgroundColor: "var(--color-surface)",
          borderLeft: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.md,
            padding: `${space.lg}px ${space.xl}px`,
            borderBottom: `1px solid ${neutral[200]}`,
          }}
        >
          <span
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              flex: 1,
            }}
          >
            触发器详情
          </span>
          <button
            type="button"
            data-testid="trigger-detail-close"
            onClick={onClose}
            aria-label="关闭详情"
            style={{
              width: 32,
              height: 32,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              cursor: "pointer",
              fontSize: fontSize.lg,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        <div
          style={{
            flex: 1,
            overflowY: "auto",
            padding: space.lg,
            display: "flex",
            flexDirection: "column",
            gap: space.md,
          }}
        >
          {/* 顶部一句话摘要：谁 → 何时 → 发给谁，一眼看懂 */}
          <div
            data-testid="trigger-detail-summary"
            style={{
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.lg,
              backgroundColor: "var(--color-accent-soft)",
              border: "1px solid rgba(13,148,136,0.22)",
              color: neutral[900],
              fontSize: fontSize.md,
              fontWeight: 600,
              lineHeight: 1.6,
            }}
          >
            {mech} · {schedule}
            <br />
            发给 {recipient}
          </div>

          <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap" }}>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                padding: `${space.xs}px ${space.sm + 2}px`,
                borderRadius: radius.pill,
                backgroundColor: kindMeta.bg,
                border: `1px solid ${kindMeta.border}`,
                color: kindMeta.color,
                fontSize: fontSize.sm,
                fontWeight: 500,
              }}
            >
              {mechanismLabelOf(item)}
            </span>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                padding: `${space.xs}px ${space.sm + 2}px`,
                borderRadius: radius.pill,
                backgroundColor: statusMeta.bg,
                border: `1px solid ${statusMeta.border}`,
                color: statusMeta.color,
                fontSize: fontSize.sm,
                fontWeight: 500,
              }}
            >
              {statusMeta.label}
            </span>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                padding: `${space.xs}px ${space.sm + 2}px`,
                borderRadius: radius.pill,
                backgroundColor: sourceMeta.bg,
                border: `1px solid ${sourceMeta.border}`,
                color: sourceMeta.color,
                fontSize: fontSize.sm,
                fontWeight: 500,
              }}
            >
              {sourceMeta.label}
            </span>
          </div>

          {blocks.map((b) => (
            <div
              key={b.title}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  fontSize: fontSize.md,
                  fontWeight: 600,
                  color: neutral[800],
                  paddingTop: space.sm,
                  borderTop: `1px solid ${neutral[200]}`,
                }}
              >
                <span aria-hidden style={{ color: "#0D9488" }}>
                  {b.icon}
                </span>
                {b.title}
              </div>
              {b.rows.map((r) => (
                <DetailRow
                  key={r.label}
                  label={r.label}
                  value={r.value}
                  testid={r.testid}
                />
              ))}
            </div>
          ))}

          {/* raw id 只留在这里，默认收起：需要排障时再展开 */}
          <button
            type="button"
            data-testid="trigger-detail-raw-toggle"
            onClick={() => setShowRaw((v) => !v)}
            style={{
              alignSelf: "flex-start",
              padding: `${space.xs}px ${space.sm}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[500],
              fontSize: fontSize.sm,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            {showRaw ? "收起技术信息" : "查看技术信息（ID / 内部类型）"}
          </button>
          {showRaw && (
            <div
              data-testid="trigger-detail-raw"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.xs,
              }}
            >
              <DetailRow label="触发器 ID" value={item.id} />
              <DetailRow
                label="内部类型"
                value={`${KIND_LABEL[item.kind] ?? item.kind} (${item.kind})`}
              />
              <DetailRow
                label="范围 ID"
                value={`${item.scopeType ?? "—"} / ${item.scopeId ?? "—"}`}
              />
              <DetailRow
                label="归属实例 ID"
                value={item.ownerInstanceId ?? "—"}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 新建定时任务对话框 ------------------------------ */

type RepeatMode = "once" | "daily" | "weekly" | "hours" | "minutes";

/** datetime-local 默认值：当前时间 + 10 分钟（本地时区，提交时转 ISO）。 */
function defaultLocalDateTime(): string {
  const d = new Date(Date.now() + 10 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const REPEAT_OPTIONS: { key: RepeatMode; label: string }[] = [
  { key: "once", label: "不重复（只执行一次）" },
  { key: "daily", label: "每天同一时间" },
  { key: "weekly", label: "每周同一时间" },
  { key: "hours", label: "每隔 N 小时" },
  { key: "minutes", label: "每隔 N 分钟" },
];

const fieldStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: `${space.sm}px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
  fontSize: fontSize.md,
  fontFamily: fontFamily.body,
};

const labelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: space.xs,
  fontSize: fontSize.sm,
  fontWeight: 600,
  color: neutral[700],
};

/**
 * 新建定时唤醒：指定「哪个团队的哪个席位 + 何时 + 重复频率 + 唤醒词」。
 * 服务端解析群聊频道与身份，避免前端伪造；创建成功后由调用方 invalidate 列表。
 */
function CreateScheduleDialog({
  open,
  onClose,
  teams,
  initialTeamId,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  teams: TeamDto[];
  initialTeamId: string;
  onCreated: (hook: CreatedHook) => void;
}) {
  const [teamId, setTeamId] = useState(initialTeamId);
  const [targetInstanceId, setTargetInstanceId] = useState("");
  const [firstAt, setFirstAt] = useState(defaultLocalDateTime);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("daily");
  const [intervalCount, setIntervalCount] = useState(2);
  const [maxFires, setMaxFires] = useState("30");
  const [wakeText, setWakeText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTeamId(initialTeamId);
      setTargetInstanceId("");
      setError(null);
    }
  }, [open, initialTeamId]);

  const membersQuery = useQuery<TeamDto>({
    queryKey: ["team", { id: teamId, scope: "trigger-create" }],
    queryFn: () => teamsApi.get(teamId),
    enabled: open && !!teamId,
  });
  const members = useMemo<TeamMemberDto[]>(
    () => membersQuery.data?.members ?? [],
    [membersQuery.data],
  );
  useEffect(() => {
    // 只能选有会话的席位：hook 在同会话里投递唤醒，无会话的席位到点必然失效。
    const selectable = members.filter((m) => m.sessionStatus);
    if (
      selectable.length > 0 &&
      !selectable.some((m) => m.id === targetInstanceId)
    ) {
      setTargetInstanceId(selectable[0].id);
    }
  }, [members, targetInstanceId]);

  const mutation = useMutation({
    mutationFn: () => {
      const intervalMs =
        repeatMode === "once"
          ? null
          : repeatMode === "daily"
            ? 86_400_000
            : repeatMode === "weekly"
              ? 604_800_000
              : repeatMode === "hours"
                ? intervalCount * 3_600_000
                : intervalCount * 60_000;
      const max = maxFires.trim() ? Number(maxFires) : null;
      return hooksApi.create({
        teamId,
        targetInstanceId,
        wakeText: wakeText.trim(),
        dueAt: new Date(firstAt).toISOString(),
        repeatIntervalMs: intervalMs,
        repeatMaxFires:
          intervalMs !== null && max !== null && Number.isFinite(max)
            ? Math.max(1, Math.floor(max))
            : null,
      });
    },
    onSuccess: (hook) => {
      setWakeText("");
      onCreated(hook);
    },
    onError: (err) => {
      setError(
        isApiError(err) ? `${err.code}：${err.message}` : "创建失败，请重试",
      );
    },
  });

  if (!open) return null;
  return (
    <div
      data-testid="create-schedule-modal"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 50,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "rgba(15,23,42,.45)",
        ...baseFont,
      }}
    >
      <div
        style={{
          width: 520,
          maxWidth: "94%",
          maxHeight: "92%",
          overflowY: "auto",
          backgroundColor: "var(--color-surface)",
          borderRadius: radius.lg,
          boxShadow: shadow.lg,
          padding: space.xl,
          display: "flex",
          flexDirection: "column",
          gap: space.md,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
          <span
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              flex: 1,
            }}
          >
            新建定时任务
          </span>
          <button
            type="button"
            data-testid="create-schedule-close"
            onClick={onClose}
            aria-label="关闭"
            style={{
              width: 32,
              height: 32,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              cursor: "pointer",
              fontSize: fontSize.lg,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        <label style={labelStyle}>
          团队
          <select
            data-testid="create-schedule-team"
            value={teamId}
            onChange={(e) => {
              setTeamId(e.target.value);
              setTargetInstanceId("");
            }}
            style={fieldStyle}
          >
            <option value="">选择团队…</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>

        <label style={labelStyle}>
          唤醒哪个 Agent 席位
          <select
            data-testid="create-schedule-target"
            value={targetInstanceId}
            onChange={(e) => setTargetInstanceId(e.target.value)}
            style={fieldStyle}
          >
            <option value="">选择席位…</option>
            {members.map((m) => (
              <option key={m.id} value={m.id} disabled={!m.sessionStatus}>
                {m.alias || m.agent?.name || m.id}
                {m.agent?.role ? `（${m.agent.role}）` : ""}
                {!m.sessionStatus ? "（暂无会话，不可选）" : ""}
              </option>
            ))}
          </select>
        </label>

        <label style={labelStyle}>
          首次触发时间（本地时区）
          <input
            data-testid="create-schedule-first-at"
            type="datetime-local"
            value={firstAt}
            onChange={(e) => setFirstAt(e.target.value)}
            style={fieldStyle}
          />
        </label>

        <label style={labelStyle}>
          重复频率
          <select
            data-testid="create-schedule-repeat"
            value={repeatMode}
            onChange={(e) => setRepeatMode(e.target.value as RepeatMode)}
            style={fieldStyle}
          >
            {REPEAT_OPTIONS.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
        </label>

        {(repeatMode === "hours" || repeatMode === "minutes") && (
          <label style={labelStyle}>
            {repeatMode === "hours" ? "每隔几小时" : "每隔几分钟"}
            <input
              data-testid="create-schedule-interval-count"
              type="number"
              min={1}
              max={repeatMode === "hours" ? 24 : 1440}
              value={intervalCount}
              onChange={(e) =>
                setIntervalCount(Math.max(1, Number(e.target.value) || 1))
              }
              style={fieldStyle}
            />
          </label>
        )}

        {repeatMode !== "once" && (
          <label style={labelStyle}>
            最多执行次数（留空 = 长期重复，最长 90 天）
            <input
              data-testid="create-schedule-max-fires"
              type="number"
              min={1}
              max={366}
              value={maxFires}
              onChange={(e) => setMaxFires(e.target.value)}
              style={fieldStyle}
            />
          </label>
        )}

        <label style={labelStyle}>
          唤醒内容（下一轮 Agent 会看到这段话）
          <textarea
            data-testid="create-schedule-wake-text"
            value={wakeText}
            onChange={(e) => setWakeText(e.target.value)}
            placeholder="例如：检查昨天的告警是否都已处理，并在群里汇总未闭环项"
            rows={4}
            style={{ ...fieldStyle, resize: "vertical" }}
          />
        </label>

        {error && (
          <div
            data-testid="create-schedule-error"
            role="alert"
            style={{
              fontSize: fontSize.sm,
              color: "var(--color-danger-text)",
              backgroundColor: "var(--color-danger-soft)",
              border: "1px solid rgba(239,68,68,0.22)",
              borderRadius: radius.md,
              padding: `${space.sm}px ${space.md}px`,
            }}
          >
            {error}
          </div>
        )}

        <div
          style={{ display: "flex", justifyContent: "flex-end", gap: space.sm }}
        >
          <button
            type="button"
            data-testid="create-schedule-cancel"
            onClick={onClose}
            style={{
              padding: `${space.sm}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.md,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            取消
          </button>
          <button
            type="button"
            data-testid="create-schedule-submit"
            disabled={
              mutation.isPending ||
              !teamId ||
              !targetInstanceId ||
              !wakeText.trim() ||
              !firstAt
            }
            onClick={() => {
              setError(null);
              mutation.mutate();
            }}
            style={{
              padding: `${space.sm}px ${space.lg}px`,
              borderRadius: radius.md,
              border: "1px solid rgba(13,148,136,0.28)",
              backgroundColor: "var(--color-accent-soft)",
              color: "#0D9488",
              fontSize: fontSize.md,
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              opacity:
                mutation.isPending ||
                !teamId ||
                !targetInstanceId ||
                !wakeText.trim() ||
                !firstAt
                  ? 0.5
                  : 1,
            }}
          >
            {mutation.isPending ? "创建中…" : "创建定时任务"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 触发机制说明 ------------------------------ */

const MECHANISM_HELP: {
  key: Mechanism;
  icon: string;
  label: string;
  desc: string;
}[] = [
  {
    key: "once",
    icon: "◔",
    label: "一次性定时",
    desc: "到点唤醒某个 Agent 一次，例如「30 分钟后提醒我复核」。到期即结束。",
  },
  {
    key: "repeat",
    icon: "↻",
    label: "周期定时",
    desc: "每天 / 每周 / 每 N 小时重复唤醒同一个 Agent，适合每日巡检、定时汇总。可设次数上限。",
  },
  {
    key: "condition",
    icon: "◑",
    label: "条件触发",
    desc: "满足条件才唤醒，例如团队静默、会话空闲；系统持续评估，不设固定时刻。",
  },
  {
    key: "system",
    icon: "⬡",
    label: "系统自动",
    desc: "平台内置的催办、评审超时、进度巡检、记忆整理等。由系统排期，成员只读。",
  },
];

/** 顶部可折叠说明：直接回答「到底有哪几种触发机制」，避免面对内部 kind 一脸茫然。 */
function MechanismHelp() {
  const [open, setOpen] = useState(false);
  return (
    <div
      data-testid="trigger-mechanism-help"
      style={{
        borderRadius: radius.lg,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: "var(--color-surface)",
        padding: `${space.md}px ${space.lg}px`,
        boxShadow: shadow.sm,
      }}
    >
      <button
        type="button"
        data-testid="trigger-mechanism-help-toggle"
        onClick={() => setOpen((v) => !v)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          padding: 0,
          border: "none",
          background: "transparent",
          color: neutral[700],
          fontSize: fontSize.md,
          fontWeight: 600,
          cursor: "pointer",
          fontFamily: fontFamily.body,
        }}
      >
        <span aria-hidden style={{ color: "#0D9488" }}>
          ◷
        </span>
        看不懂触发方式？点这里看懂四种机制
        <span style={{ color: neutral[400], fontSize: fontSize.sm }}>
          {open ? "收起" : "展开"}
        </span>
      </button>
      {open && (
        <div
          data-testid="trigger-mechanism-help-body"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit,minmax(230px,1fr))",
            gap: space.sm,
            marginTop: space.md,
          }}
        >
          {MECHANISM_HELP.map((m) => (
            <div
              key={m.key}
              style={{
                padding: `${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: neutral[50],
                border: `1px solid ${neutral[200]}`,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: space.sm,
                  fontSize: fontSize.md,
                  fontWeight: 600,
                  color: neutral[800],
                }}
              >
                <span aria-hidden style={{ color: "#0D9488" }}>
                  {m.icon}
                </span>
                {m.label}
              </div>
              <div
                style={{
                  marginTop: space.xs,
                  fontSize: fontSize.sm,
                  color: neutral[600],
                  lineHeight: 1.6,
                }}
              >
                {m.desc}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ================================ 页面组件 ================================ */

const PAGE_SIZE = 20;
/** 客户端过滤模式下的取回上限（后端最大 100）。 */
const FETCH_ALL_SIZE = 100;
/** 实时兜底轮询（workers/memories/团队会话既定 10-30s 模式，取中值 15s）。 */
const POLL_INTERVAL_MS = 15_000;

export default function TriggersPage() {
  const queryClient = useQueryClient();
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const isAdmin = user?.roleName === "admin";

  /* ---------- 筛选状态 ---------- */
  const [kindTab, setKindTab] = useState<KindTab>("");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [page, setPage] = useState(1);
  /** 成员视角的团队范围（成员无 teamId 查列表会被 403，先选范围再查）。 */
  const [teamId, setTeamId] = useState("");

  /* ---------- 30s tick：驱动「还有 X」倒计时重算 ---------- */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  /* ---------- 搜索防抖 300ms（照抄 memories 页） ---------- */
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  /* ---------- 筛选切换重置页码 ---------- */
  useEffect(() => {
    setPage(1);
  }, [kindTab, sourceFilter, teamId]);

  /* ---------- 新建定时任务对话框 ---------- */
  const [createOpen, setCreateOpen] = useState(false);

  /* ---------- 客户端过滤模式：机制分类 / 来源 / 关键字跨 kind，取回全量再过滤 ---------- */
  const clientFilterActive =
    sourceFilter !== "" ||
    debouncedKeyword !== "" ||
    (kindTab !== "" && kindTab !== "event");

  /* ---------- 团队候选：成员按团队范围查列表，admin 新建时也要选团队 ---------- */
  const teamsQuery = useQuery({
    queryKey: ["teams", { scope: "trigger-picker" }],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: !!token,
  });
  const teamOptions: TeamDto[] = teamsQuery.data?.items ?? [];

  /* ---------- 事件 Tab：预留类型，不发请求 ---------- */
  const isEventTab = kindTab === "event";
  /* ---------- 成员未选团队范围：不发请求，渲染选择器 ---------- */
  const needsTeamScope = !isAdmin && teamId === "";

  /* ---------- 数据查询 ---------- */
  const triggersQuery = useQuery<TriggersResponse>({
    queryKey: [
      "triggers",
      {
        mechanism: kindTab || undefined,
        teamId: teamId || undefined,
        fetchAll: clientFilterActive,
        page: clientFilterActive ? 1 : page,
      },
    ],
    queryFn: () =>
      api.get<TriggersResponse>("/triggers", {
        query: {
          ...(teamId ? { teamId } : {}),
          page: clientFilterActive ? 1 : page,
          pageSize: clientFilterActive ? FETCH_ALL_SIZE : PAGE_SIZE,
        },
      }),
    enabled: !!token && !isEventTab && !needsTeamScope,
    refetchInterval: POLL_INTERVAL_MS,
  });

  /* ---------- 实时：receipt/round 事件 → 列表失效重取（+ 轮询兜底） ---------- */
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["triggers"] });
  useRealtimeEvents({
    onReceiptAcked: invalidate,
    onReceiptExpired: invalidate,
    onRoundComplete: invalidate,
    onRoundStale: invalidate,
  });

  /* ---------- 客户端过滤 + 分页 ---------- */
  const { displayItems, displayTotal, totalPages } = useMemo(() => {
    const fetched = triggersQuery.data?.items ?? [];
    const kw = debouncedKeyword.toLowerCase();
    const filtered = fetched.filter((item) => {
      if (
        kindTab !== "" &&
        kindTab !== "event" &&
        mechanismOf(item) !== kindTab
      ) {
        return false;
      }
      if (sourceFilter !== "" && item.source !== sourceFilter) return false;
      if (kw) {
        const hay = [
          item.id,
          item.kind,
          item.scopeType ?? "",
          item.scopeId ?? "",
          item.ownerInstanceId ?? "",
          item.skipReason ?? "",
          item.lastError ?? "",
          item.display?.scopeLabel ?? "",
          item.display?.scopeTeam ?? "",
          item.display?.ownerLabel ?? "",
          item.display?.taskLabel ?? "",
          item.display?.description ?? "",
          item.display?.mechanismLabel ?? "",
          item.display?.scheduleText ?? "",
          item.display?.creatorLabel ?? "",
          item.display?.recipientLabel ?? "",
          item.display?.recipientChannel ?? "",
          item.display?.repeatText ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    if (!clientFilterActive) {
      return {
        displayItems: filtered,
        displayTotal: triggersQuery.data?.total ?? 0,
        totalPages: Math.max(
          1,
          Math.ceil((triggersQuery.data?.total ?? 0) / PAGE_SIZE),
        ),
      };
    }
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    const safePage = Math.min(page, pages);
    return {
      displayItems: filtered.slice(
        (safePage - 1) * PAGE_SIZE,
        safePage * PAGE_SIZE,
      ),
      displayTotal: filtered.length,
      totalPages: pages,
    };
  }, [
    triggersQuery.data,
    kindTab,
    sourceFilter,
    debouncedKeyword,
    clientFilterActive,
    page,
  ]);

  /* ---------- 详情抽屉 ---------- */
  const [detailItem, setDetailItem] = useState<TriggerItem | null>(null);

  /* ---------- 取消 ---------- */
  const [cancelTarget, setCancelTarget] = useState<TriggerItem | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  useEffect(() => {
    if (!cancelError) return;
    const timer = setTimeout(() => setCancelError(null), 5000);
    return () => clearTimeout(timer);
  }, [cancelError]);

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.delete<TriggerItem>(`/triggers/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["triggers"] });
      setCancelTarget(null);
      setCancelError(null);
    },
    onError: (err) => {
      // 服务端错误码/文案原样展示（如 TRIGGER_SYSTEM_READONLY / TRIGGER_FORBIDDEN / TRIGGER_NOT_FOUND）
      setCancelError(
        isApiError(err) ? `${err.code}：${err.message}` : "取消失败，请重试",
      );
    },
  });

  /* ---------- 取消按钮可见性：仅 pending/firing 行；非 admin 的 system 行不渲染 ---------- */
  const canShowCancel = (item: TriggerItem): boolean => {
    if (item.status !== "pending" && item.status !== "firing") return false;
    if (item.source === "system" && !isAdmin) return false;
    return true;
  };

  /* ---------- 403 team-scope 的可读兜底 ---------- */
  const queryErrorCode = isApiError(triggersQuery.error)
    ? triggersQuery.error.code
    : null;
  const isScopeError = queryErrorCode === "TRIGGER_TEAM_SCOPE_REQUIRED";

  return (
    <PageWindow
      testId="triggers-root"
      style={{ ...baseFont, position: "relative" }}
    >
      <style>{rowCss}</style>

      {/* ⓪ 机制说明：一眼看懂平台支持哪几种触发方式 */}
      <MechanismHelp />

      {/* ① 工具条：机制 Tab + source 筛选 + 搜索 + 新建 */}
      <div style={{ display: "flex", flexDirection: "column", gap: space.md }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.lg,
            flexWrap: "wrap",
          }}
        >
          <SegmentedTabs
            testId="trigger-kind-tabs"
            optionTestId="trigger-kind-tab"
            items={MECHANISM_TABS}
            active={kindTab}
            onChange={(k) => setKindTab(k as KindTab)}
          />
          <button
            type="button"
            data-testid="trigger-create-open"
            onClick={() => setCreateOpen(true)}
            style={{
              padding: `${space.sm}px ${space.lg}px`,
              borderRadius: radius.md,
              border: "1px solid rgba(13,148,136,0.28)",
              backgroundColor: "var(--color-accent-soft)",
              color: "#0D9488",
              fontSize: fontSize.md,
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              whiteSpace: "nowrap",
            }}
          >
            ＋ 新建定时任务
          </button>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.sm,
              flex: 1,
              minWidth: 200,
              maxWidth: 300,
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
              boxShadow: shadow.sm,
              marginLeft: "auto",
            }}
          >
            <span
              aria-hidden
              style={{
                fontSize: fontSize.lg,
                color: neutral[400],
                lineHeight: 1,
              }}
            >
              ⌕
            </span>
            <input
              data-testid="trigger-search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索名称 / 内容 / 机制 / 创建者…"
              aria-label="搜索触发器"
              style={{
                flex: 1,
                minWidth: 0,
                border: "none",
                background: "transparent",
                fontSize: fontSize.md,
                color: neutral[800],
                fontFamily: fontFamily.body,
              }}
            />
          </div>
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.md,
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>
            来源
          </span>
          <SegmentedTabs
            testId="trigger-source-tabs"
            optionTestId="trigger-source-tab"
            items={SOURCE_TABS}
            active={sourceFilter}
            onChange={(k) => setSourceFilter(k as SourceFilter)}
          />
          {/* 成员团队范围选择器 */}
          {!isAdmin && (
            <select
              data-testid="trigger-team-scope"
              value={teamId}
              onChange={(e) => setTeamId(e.target.value)}
              aria-label="团队范围"
              style={{
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[800],
                fontSize: fontSize.md,
                fontFamily: fontFamily.body,
                maxWidth: 280,
              }}
            >
              <option value="">选择团队范围…</option>
              {teamOptions.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* ② 事件 Tab：预留类型空态（不发请求、不报错） */}
      {isEventTab ? (
        <EmptyState
          title="暂无事件触发器"
          description="事件触发器为预留类型，当前版本尚未接入。一次性定时、周期定时、条件触发、系统自动四类请切换上方 Tab 查看。"
          icon="◈"
        />
      ) : needsTeamScope ? (
        /* ③ 成员未选团队范围：明确提示而非 raw 403 */
        <EmptyState
          title="请选择团队范围"
          description="成员查看触发器列表需要按团队过滤（全局列表仅管理员可见），请在上方选择团队后再查看。"
          icon="⬡"
        />
      ) : triggersQuery.isPending ? (
        <div
          data-testid="triggers-loading"
          style={{
            fontSize: fontSize.md,
            color: neutral[400],
            padding: `${space.xxl}px 0`,
            textAlign: "center",
          }}
        >
          加载中…
        </div>
      ) : triggersQuery.isError ? (
        <div
          data-testid="triggers-error"
          role="alert"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: space.md,
            padding: `${space.xl}px`,
            textAlign: "center",
          }}
        >
          <div
            style={{ fontSize: fontSize.md, color: "var(--color-danger-text)" }}
          >
            {isScopeError
              ? "当前账号需要按团队范围查看，请在上方选择团队后再试。"
              : isApiError(triggersQuery.error)
                ? `${triggersQuery.error.code}：${triggersQuery.error.message}`
                : "加载触发器列表失败"}
          </div>
          <button
            type="button"
            data-testid="triggers-retry"
            onClick={() => triggersQuery.refetch()}
            style={{
              padding: `${space.sm}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.md,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            重试
          </button>
        </div>
      ) : displayItems.length === 0 ? (
        <EmptyState
          title="暂无触发器"
          description={
            debouncedKeyword || sourceFilter || kindTab
              ? "当前筛选条件下没有匹配的触发器，换个条件试试。"
              : "当前还没有触发器，Agent 运行时创建后会显示在这里。"
          }
          icon="◷"
        />
      ) : (
        <>
          {/* 计数 */}
          <div
            data-testid="triggers-count"
            style={{ fontSize: fontSize.sm, color: neutral[400] }}
          >
            共 {displayTotal} 个触发器
          </div>

          {/* 列表 */}
          <div
            data-testid="triggers-list"
            style={{ display: "flex", flexDirection: "column", gap: space.sm }}
          >
            {displayItems.map((item) => {
              const kindMeta = KIND_META[item.kind] ?? KIND_META_FALLBACK;
              const statusMeta = STATUS_META[item.status];
              const sourceMeta = SOURCE_META[item.source];
              const scopeText = scopeTextOf(item);
              return (
                <div
                  key={item.id}
                  data-testid="trigger-row"
                  data-trigger-id={item.id}
                  data-kind={item.kind}
                  data-status={item.status}
                  data-source={item.source}
                  className="trig-row"
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: space.md,
                    padding: `${space.md}px ${space.lg}px`,
                    borderRadius: radius.lg,
                    backgroundColor: "var(--color-surface)",
                    border: `1px solid ${neutral[200]}`,
                    boxShadow: shadow.sm,
                    ...baseFont,
                  }}
                >
                  {/* 类型徽章 */}
                  <span
                    data-testid="trigger-kind"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      padding: `${space.xs}px ${space.sm + 2}px`,
                      borderRadius: radius.pill,
                      backgroundColor: kindMeta.bg,
                      border: `1px solid ${kindMeta.border}`,
                      color: kindMeta.color,
                      fontSize: fontSize.xs,
                      fontWeight: 500,
                      lineHeight: 1.4,
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      marginTop: 2,
                    }}
                  >
                    {mechanismLabelOf(item)}
                  </span>

                  {/* 主体 */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.sm,
                        flexWrap: "wrap",
                      }}
                    >
                      {/* 标题：display.description（人话，单行省略）；永不用 id */}
                      <span
                        data-testid="trigger-title"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: fontSize.md,
                          fontWeight: 600,
                          color: neutral[900],
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {rowTitleOf(item)}
                      </span>
                      {/* 状态徽章（同 StatusBadge 视觉式；共享组件仅支持任务四态） */}
                      <span
                        data-testid="trigger-status"
                        data-status={item.status}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: space.xs,
                          padding: `${space.xs}px ${space.sm + 2}px`,
                          borderRadius: radius.pill,
                          backgroundColor: statusMeta.bg,
                          border: `1px solid ${statusMeta.border}`,
                          color: statusMeta.color,
                          fontSize: fontSize.xs,
                          fontWeight: 500,
                          lineHeight: 1.4,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span
                          aria-hidden
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: "50%",
                            backgroundColor: statusMeta.color,
                            flexShrink: 0,
                          }}
                        />
                        {statusMeta.label}
                      </span>
                      {/* 来源徽章（服务端派生值） */}
                      <span
                        data-testid="trigger-source"
                        data-source={item.source}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          padding: `${space.xs}px ${space.sm + 2}px`,
                          borderRadius: radius.pill,
                          backgroundColor: sourceMeta.bg,
                          border: `1px solid ${sourceMeta.border}`,
                          color: sourceMeta.color,
                          fontSize: fontSize.xs,
                          fontWeight: 500,
                          lineHeight: 1.4,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {sourceMeta.label}
                      </span>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.md,
                        marginTop: space.xs,
                        flexWrap: "wrap",
                        fontSize: fontSize.sm,
                        color: neutral[500],
                      }}
                    >
                      {/* 时间/对象全部用人话；raw id 仅在详情「技术信息」折叠区 */}
                      <span data-testid="trigger-due">
                        ⏱ {item.display?.scheduleText ?? formatDue(item, now)}
                      </span>
                      <span data-testid="trigger-owner">
                        发给 {recipientTextOf(item)}
                      </span>
                      <span data-testid="trigger-scope">范围 {scopeText}</span>
                      <span data-testid="trigger-fire-count">
                        触发 {item.fireCount} 次
                      </span>
                    </div>
                    {/* 描述：服务端 display.description（WHAT 一行摘要）；与标题同文案时不重复渲染（AES-15） */}
                    {item.display?.description &&
                      item.display.description !== rowTitleOf(item) && (
                        <div
                          data-testid="trigger-desc"
                          style={{
                            marginTop: space.xs,
                            fontSize: fontSize.sm,
                            color: neutral[600],
                            wordBreak: "break-word",
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                          }}
                        >
                          {item.display.description}
                        </div>
                      )}
                    {/* skipReason：回答「为什么没醒」；已取消行则回答「为什么取消」。
                        只有真实原因才高亮；「未记录」的历史行走低调样式，避免暗色下满屏黄条。 */}
                    {(item.skipReason || item.status === "cancelled") && (
                      <div
                        data-testid="trigger-skip-reason"
                        style={{
                          marginTop: space.xs,
                          fontSize: fontSize.sm,
                          color: item.skipReason
                            ? "var(--color-warn-text)"
                            : neutral[400],
                          backgroundColor: item.skipReason
                            ? "var(--color-warn-bg)"
                            : "transparent",
                          border: item.skipReason
                            ? "1px solid var(--color-warn-border)"
                            : `1px dashed ${neutral[300]}`,
                          padding: `${space.xs}px ${space.sm + 2}px`,
                          borderRadius: radius.md,
                          wordBreak: "break-word",
                        }}
                      >
                        {item.status === "cancelled"
                          ? "取消原因"
                          : "未触发原因"}
                        ：
                        {item.skipReason ??
                          "未记录（历史数据，当时未写入取消原因）"}
                      </div>
                    )}
                  </div>

                  {/* 操作区 */}
                  <div
                    style={{
                      display: "flex",
                      gap: space.sm,
                      flexShrink: 0,
                      marginTop: 2,
                    }}
                  >
                    <button
                      type="button"
                      data-testid="trigger-detail"
                      data-trigger-id={item.id}
                      onClick={() => setDetailItem(item)}
                      style={{
                        padding: `${space.xs}px ${space.md}px`,
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        backgroundColor: "var(--color-surface)",
                        color: neutral[600],
                        fontSize: fontSize.sm,
                        cursor: "pointer",
                        fontFamily: fontFamily.body,
                      }}
                    >
                      详情
                    </button>
                    {canShowCancel(item) && (
                      <button
                        type="button"
                        data-testid="trigger-cancel"
                        data-trigger-id={item.id}
                        onClick={() => {
                          setCancelError(null);
                          setCancelTarget(item);
                        }}
                        style={{
                          padding: `${space.xs}px ${space.md}px`,
                          borderRadius: radius.md,
                          border: "1px solid rgba(239,68,68,0.22)",
                          backgroundColor: "var(--color-surface)",
                          color: "var(--color-danger-text)",
                          fontSize: fontSize.sm,
                          cursor: "pointer",
                          fontFamily: fontFamily.body,
                        }}
                      >
                        取消
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 分页（共享 Pagination 组件） */}
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              marginTop: space.md,
            }}
          >
            <Pagination
              page={clientFilterActive ? Math.min(page, totalPages) : page}
              totalPages={totalPages}
              onPageChange={(p) => setPage(p)}
              dataTestId="triggers-pagination"
            />
          </div>
        </>
      )}

      {/* 取消失败提示（服务端错误码原样展示） */}
      {cancelError && (
        <div
          data-testid="trigger-cancel-error"
          role="alert"
          style={{
            fontSize: fontSize.sm,
            color: "var(--color-danger-text)",
            display: "flex",
            alignItems: "center",
            gap: space.xs,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: "var(--color-danger-soft)",
            border: "1px solid rgba(239,68,68,0.22)",
          }}
        >
          <span aria-hidden style={{ fontWeight: 700 }}>
            !
          </span>
          {cancelError}
        </div>
      )}

      {/* 取消二次确认 */}
      <ConfirmDialog
        open={!!cancelTarget}
        testid="confirm-cancel-trigger"
        title="取消触发器"
        description={
          cancelTarget
            ? `确定取消「${rowTitleOf(cancelTarget)}」吗？取消后该 ${mechanismLabelOf(cancelTarget)} 不再触发，此操作不可恢复。`
            : undefined
        }
        confirmLabel="确认取消"
        pendingLabel="取消中…"
        danger
        submitting={cancelMutation.isPending}
        onClose={() => {
          setCancelTarget(null);
          cancelMutation.reset();
        }}
        onConfirm={() => {
          if (cancelTarget) cancelMutation.mutate(cancelTarget.id);
        }}
      />

      {/* 行详情抽屉 */}
      {detailItem && (
        <TriggerDetailDrawer
          item={detailItem}
          onClose={() => setDetailItem(null)}
        />
      )}

      {/* 新建定时唤醒（服务端创建 hook + 配套触发器） */}
      <CreateScheduleDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        teams={teamOptions}
        initialTeamId={teamId}
        onCreated={() => {
          setCreateOpen(false);
          invalidate();
        }}
      />
    </PageWindow>
  );
}
