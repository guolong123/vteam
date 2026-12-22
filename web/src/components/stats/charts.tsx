"use client";

import { Icon } from "@/src/components/ui/icon";

/**
 * 统计看板图表原语（web 生产版）
 * =====================================================================
 * 由 `docs/agent-platform/prototypes/_shared/charts.tsx`（已验证的视觉原型）移植而来，
 * 两处关键差异（移植时不能照抄的地方）：
 *
 * 1. **配色改用 CSS 变量 token**（`neutral[i]` = `var(--color-neutral-i)`）：原型是固定
 *    浅色站，生产站是 light/dark 双主题，写死十六进制色在暗色主题下会「白卡片上贴灰字」。
 *    唯一的例外是 `CHART_COLORS` —— 它是**语义色板**（同一系列在所有图里必须同色），
 *    P3-2 起主序列锚定品牌青 `--color-chart-primary`，辅助序列用绿/紫/蓝/琥珀等 token，
 *    暗色下由 `.dark` 统一提亮。
 * 2. **不依赖任何图表库**：保持零第三方依赖（与原型的取舍一致），几何全用 SVG + HTML 层
 *    绝对定位，避免引入 recharts/echarts 的体积与暗色主题适配成本。
 *
 * 统一约定：
 * - `viewBox` + CSS 宽度 100% ⇒ 容器宽度变化自动缩放，不做 resize 监听；
 * - 文字层用 HTML 绝对定位（不随 viewBox 拉伸，避免字被拉扁）；
 * - 空数据一律渲染 `EmptyChart`，不画半张空轴；
 * - 根节点带 `data-testid` + `role="img"` + `aria-label`。
 */
import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ============================================================
 * 一、格式化（全站统计只从这里取，避免各处各写一套 toFixed）
 * ============================================================ */

/** 整数千分位；null/undefined ⇒ 「—」（未知不显示 0）。 */
export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return Math.round(n).toLocaleString("en-US");
}

/** 紧凑数值：1,234 → 1.2K；1,234,567 → 1.23M。 */
export function fmtCompact(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return `${Math.round(n)}`;
}

/**
 * 金额。**null ⇒ 「—」**，绝不渲染 $0.00 —— 服务端 cost=null 的语义是
 * 「上游未上报（未知）」，渲染成 0 会把「没统计到」误读成「不花钱」。
 */
export function fmtMoney(n: number | null | undefined, currency = "$"): string {
  if (n === null || n === undefined) return "—";
  if (Math.abs(n) >= 1000) return `${currency}${(n / 1000).toFixed(2)}K`;
  return `${currency}${n.toFixed(2)}`;
}

/** 百分比：0.7823 → 78.2%。 */
export function fmtPct(r: number | null | undefined, digits = 1): string {
  if (r === null || r === undefined) return "—";
  return `${(r * 100).toFixed(digits)}%`;
}

/** 带符号百分比：0.12 → +12.0%；null ⇒ 「—」。 */
export function fmtSignedPct(r: number | null | undefined, digits = 1): string {
  if (r === null || r === undefined) return "—";
  return `${r >= 0 ? "+" : ""}${(r * 100).toFixed(digits)}%`;
}

/** 时长：小时；≥24h 折算成天。 */
export function fmtHours(h: number | null | undefined): string {
  if (h === null || h === undefined) return "—";
  return h >= 24 ? `${(h / 24).toFixed(1)}d` : `${h.toFixed(1)}h`;
}

/* ============================================================
 * 二、语义色板（跨图同系列必须同色；引用 theme tokens 的 roles）
 * ============================================================ */

export const CHART_COLORS = {
  /** 主序列（新建任务 / 输入 token）：品牌青，与全站主色同源 */
  tasksCreated: "var(--color-chart-primary)",
  /** 完成相关：绿 */
  tasksCompleted: "var(--color-chart-success)",
  /** 产出物：紫 */
  artifacts: "var(--color-chart-accent)",
  artifactVersions: "var(--color-chart-accent)",
  input: "var(--color-chart-primary)",
  output: "var(--color-chart-success)",
  reasoning: "var(--color-chart-warn)",
  cacheRead: "var(--color-chart-info)",
  cacheWrite: "var(--color-neutral-400)",
  /** 成本：红——它是「要盯住」的那条线 */
  cost: "var(--color-chart-danger)",
  messages: "var(--color-chart-violet)",
  review: "var(--color-chart-warn)",
  rework: "var(--color-chart-danger)",
} as const;

/** 分类色板（RankBar / Donut 按索引取色；品牌青领衔，其余为可区分的辅助色）。 */
export const PALETTE: readonly string[] = [
  CHART_COLORS.tasksCreated,
  CHART_COLORS.artifacts,
  CHART_COLORS.tasksCompleted,
  CHART_COLORS.reasoning,
  CHART_COLORS.cacheRead,
  CHART_COLORS.messages,
  "var(--color-chart-pink)",
  "var(--color-chart-cyan)",
];

/* ============================================================
 * 三、容器：Panel / MetricCard / EmptyChart / UnknownTag
 * ============================================================ */

export interface PanelProps {
  title: ReactNode;
  /** 副标题：写**口径**（如「去重产出物 · 日粒度」），不要写营销语。 */
  subtitle?: ReactNode;
  action?: ReactNode;
  /** 详细说明（口径/算法）：渲染为标题旁的「?」悬停提示，避免长段文字占版面。 */
  help?: ReactNode;
  children?: ReactNode;
  style?: CSSProperties;
  bodyStyle?: CSSProperties;
  testId?: string;
  /** 去掉内容区默认内边距（图表贴边 / 表格用）。 */
  flush?: boolean;
}

/**
 * 「?」说明图标：把口径/算法等长段说明收进悬停/聚焦提示，不占版面。
 * 纯展示组件；文字仍保留在 title/aria-label 中，键盘可达。
 */
export function HelpTip({ text, width = 280 }: { text: ReactNode; width?: number }) {
  const [open, setOpen] = useState(false);
  const tipId = useId();
  const plain = typeof text === "string" ? text : undefined;
  return (
    <span
      style={{ position: "relative", display: "inline-flex", alignItems: "center", flexShrink: 0 }}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span
        role="img"
        aria-label={plain ?? "说明"}
        aria-describedby={open ? tipId : undefined}
        tabIndex={0}
        title={plain}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        style={{
          width: 15,
          height: 15,
          borderRadius: "50%",
          border: `1px solid ${neutral[300]}`,
          backgroundColor: "var(--color-surface)",
          color: neutral[500],
          fontSize: 10,
          fontWeight: 700,
          lineHeight: 1,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "help",
          userSelect: "none",
          flexShrink: 0,
          ...baseFont,
        }}
      >
        ?
      </span>
      {open && (
        <span
          id={tipId}
          role="tooltip"
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            left: 0,
            zIndex: 40,
            width,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            boxShadow: shadow.md,
            fontSize: fontSize.xs,
            fontWeight: 400,
            color: neutral[600],
            lineHeight: 1.55,
            textAlign: "left",
            whiteSpace: "normal",
            pointerEvents: "none",
            ...baseFont,
          }}
        >
          {text}
        </span>
      )}
    </span>
  );
}

/** 白底圆角面板（所有图表与表格的容器）。 */
export function Panel({
  title,
  subtitle,
  action,
  help,
  children,
  style,
  bodyStyle,
  testId = "panel",
  flush = false,
}: PanelProps) {
  return (
    <section
      data-testid={testId}
      style={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.lg,
        boxShadow: shadow.sm,
        overflow: "hidden",
        ...style,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: space.md,
          padding: `${space.md + 2}px ${space.lg}px`,
          borderBottom: `1px solid ${neutral[100]}`,
          flexShrink: 0,
          ...baseFont,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: fontSize.lg, fontWeight: 600, color: neutral[900], lineHeight: 1.35 }}>
            <span>{title}</span>
            {help && <HelpTip text={help} />}
          </div>
          {subtitle && (
            <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2, lineHeight: 1.4 }}>
              {subtitle}
            </div>
          )}
        </div>
        {action && <div style={{ flexShrink: 0 }}>{action}</div>}
      </header>
      <div style={{ padding: flush ? 0 : space.lg, flex: 1, minHeight: 0, ...bodyStyle }}>{children}</div>
    </section>
  );
}

export interface MetricCardProps {
  label: string;
  /** 主值（已格式化字符串；未知传「—」）。 */
  value: string;
  unit?: string;
  /** 环比变化率（0.12 = +12%）；null ⇒ 「—」。 */
  delta?: number | null;
  /** 环比语义：up-good = 涨了是好事；up-bad = 涨了要警惕（成本/返工）。 */
  deltaTone?: "up-good" | "up-bad" | "neutral";
  deltaHint?: string;
  /** 口径/提示（渲染为标签旁的「?」悬停提示，不占卡片版面）。 */
  hint?: string;
  icon?: ReactNode;
  spark?: ReactNode;
  tone?: "default" | "warn" | "danger";
  testId?: string;
  style?: CSSProperties;
  /** 点击跳转（如「新建任务」卡 → 任务看板）。缺省 = 纯展示。 */
  onClick?: () => void;
}

/** 指标卡：主值 + 环比 + 口径提示 + 迷你趋势。 */
export function MetricCard({
  label,
  value,
  unit,
  delta,
  deltaTone = "up-good",
  deltaHint,
  hint,
  icon,
  spark,
  tone = "default",
  testId = "metric-card",
  style,
  onClick,
}: MetricCardProps) {
  const valueColor = tone === "danger" ? "var(--color-danger-text)" : tone === "warn" ? "var(--color-warn-text)" : neutral[900];
  const deltaColor =
    delta === null || delta === undefined
      ? neutral[500]
      : deltaTone === "neutral"
        ? neutral[600]
        : deltaTone === "up-good"
          ? delta >= 0
            ? "var(--color-success-text)"
            : "var(--color-danger-text)"
          : delta >= 0
            ? "var(--color-danger-text)"
            : "var(--color-success-text)";
  // 无环比时不画箭头，避免出现「→ —」这种自相矛盾符号
  const arrow = delta === null || delta === undefined ? "" : delta >= 0 ? "↑" : "↓";

  return (
    <div
      data-testid={testId}
      data-label={label}
      {...(onClick
        ? {
            role: "button",
            tabIndex: 0,
            onClick,
            onKeyDown: (e: React.KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            },
          }
        : {})}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        padding: `${space.lg}px ${space.lg + 2}px`,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.lg,
        boxShadow: shadow.sm,
        minWidth: 0,
        ...(onClick ? { cursor: "pointer", transition: "border-color .12s ease" } : {}),
        ...baseFont,
        ...style,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
        {icon && (
          <span
            aria-hidden
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 22,
              height: 22,
              borderRadius: radius.sm,
              backgroundColor: neutral[100],
              color: neutral[500],
              fontSize: fontSize.md,
              flexShrink: 0,
            }}
          >
            {icon}
          </span>
        )}
        <span
          style={{
            fontSize: fontSize.md,
            color: neutral[500],
            fontWeight: 500,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {label}
        </span>
        {hint && <HelpTip text={hint} />}
        {/* 可点击的卡给一个显式 affordance：没有它用户不知道卡片能下钻 */}
        {onClick && (
          <span
            aria-hidden
            style={{ marginLeft: "auto", color: neutral[400], fontSize: fontSize.md, flexShrink: 0 }}
          >
            ›
          </span>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "baseline", gap: space.xs, minWidth: 0, flexWrap: "wrap" }}>
        <span
          style={{
            fontSize: 26,
            fontWeight: 650,
            color: valueColor,
            letterSpacing: "-.01em",
            lineHeight: 1.15,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {value}
        </span>
        {/* 单位：11px/500 neutral[500]（原 neutral[500] 对比仅 2.45:1，见视觉走查 VIS-15） */}
        {unit && <span style={{ fontSize: fontSize.xs, fontWeight: 500, color: neutral[500] }}>{unit}</span>}
      </div>

      {(delta !== undefined || deltaHint) && (
        <div style={{ display: "flex", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 2,
              fontSize: fontSize.sm,
              fontWeight: 600,
              color: deltaColor,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {delta === null || delta === undefined
              ? deltaHint
                ? null
                : "—"
              : `${arrow} ${fmtSignedPct(delta)}`}
          </span>
          {deltaHint && <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{deltaHint}</span>}
        </div>
      )}

      {spark}
    </div>
  );
}

/** 「成本未知」小标：把「未知」与「免费」在视觉上区分开（本期最重要的口径可视化）。 */export function UnknownTag({ title = "上游未上报成本（未知 ≠ 0）" }: { title?: string }) {
  return (
    <span
      title={title}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "1px 5px",
        borderRadius: radius.sm,
        backgroundColor: "var(--color-warn-bg)",
        border: "1px solid var(--color-warn-border)",
        color: "var(--color-warn-text)",
        fontSize: 12,
        fontWeight: 600,
        lineHeight: 1.5,
        whiteSpace: "nowrap",
        ...baseFont,
      }}
    >
      未知
    </span>
  );
}

/** 图表统一空态。 */
export function EmptyChart({
  title = "该区间没有数据",
  description = "换个区间，或等有数据后再看。",
  height = 180,
}: {
  title?: string;
  description?: string;
  height?: number;
}) {
  return (
    <div
      data-testid="chart-empty"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: space.xs,
        height,
        border: `1px dashed ${neutral[300]}`,
        borderRadius: radius.md,
        backgroundColor: neutral[50],
        ...baseFont,
      }}
    >
      <Icon name="inbox" size={22} style={{ color: neutral[500] }} />
      <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[500] }}>{title}</div>
      <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>{description}</div>
    </div>
  );
}

/* ============================================================
 * 四、折线图
 * ============================================================ */

export interface Series {
  key: string;
  name: string;
  values: (number | null)[];
  color?: string;
  area?: boolean;
}

/** 左内边距（留给 y 轴刻度文字）。 */
const L_PAD = 40;
const R_PAD = 12;

export interface LineChartProps {
  labels: string[];
  series: Series[];
  height?: number;
  showGrid?: boolean;
  format?: (v: number | null) => string;
  showLastValue?: boolean;
  testId?: string;
  ariaLabel?: string;
  /** y 轴强制 0 基线（条数/token 类指标必须从 0 起才诚实）。 */
  zeroBased?: boolean;
  /** x 轴最多显示几个刻度标签（宽图默认 8；窄卡片建议 4~6，避免时间标签挤在一起）。 */
  maxXTicks?: number;
  /** y 轴标签预留宽度 px（字节/速率类长标签需要比默认 40 更宽）。 */
  leftPad?: number;
  /** 绘图区右侧留白 px（默认 12）。 */
  rightPad?: number;
}

/** 多系列折线图（可选面积填充）。 */
export function LineChart({
  labels,
  series,
  height = 220,
  showGrid = true,
  format = fmtCompact,
  showLastValue = false,
  testId = "line-chart",
  ariaLabel,
  zeroBased = true,
  maxXTicks = 8,
  leftPad = L_PAD,
  rightPad = R_PAD,
}: LineChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const gradId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const n = labels.length;
  const visible = series.filter((s) => s.values.some((v) => v !== null));
  if (n === 0 || visible.length === 0) return <EmptyChart height={height} />;

  // 只有 1 个桶时（如「近 7 天 + 月粒度」）折线退化成单点：明确提示粒度大于区间，
  // 而不是让用户对着一个点猜趋势。
  if (n === 1) {
    const v = visible[0].values[0];
    return (
      <div
        data-testid={`${testId}-degenerate`}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 3,
          height,
          border: `1px dashed ${neutral[300]}`,
          borderRadius: radius.md,
          backgroundColor: neutral[50],
          ...baseFont,
        }}
      >
        <Icon name="triggers" size={20} style={{ color: neutral[500] }} />
        <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[500] }}>
          区间内只有 1 个「{labels[0]}」桶
        </div>
        <div style={{ fontSize: fontSize.xs, color: neutral[500], textAlign: "center", padding: "0 12px" }}>
          当前粒度大于所选区间，趋势不可读。请把区间调长或把粒度调细。
          {v !== null && v !== undefined ? `（本例值 ${format(v)}）` : ""}
        </div>
      </div>
    );
  }

  const all = visible.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const rawMin = Math.min(...all);
  const rawMax = Math.max(...all);
  const min = zeroBased ? 0 : Math.min(rawMin, 0);
  const max = rawMax === min ? min + 1 : rawMax;
  const span = max - min;

  const xAt = (i: number) => (n <= 1 ? 50 : (i / (n - 1)) * 100);
  const yAt = (v: number) => 100 - ((v - min) / span) * 100;

  const ticks = 4;
  const tickValues = Array.from({ length: ticks + 1 }, (_, i) => min + (span * i) / ticks);
  const labelStep = Math.max(1, Math.ceil(n / Math.max(2, maxXTicks)));

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (!el || n <= 1) return;
    const rect = el.getBoundingClientRect();
    const plotWidth = rect.width - leftPad - rightPad;
    if (plotWidth <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - leftPad) / plotWidth));
    setHoverIndex(Math.round(ratio * (n - 1)));
  };
  const activeIndex =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < n ? hoverIndex : null;
  const activeX = activeIndex !== null ? xAt(activeIndex) : 0;

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `折线图，共 ${n} 个刻度、${visible.length} 个系列`}
      onPointerMove={handlePointerMove}
      onPointerLeave={() => setHoverIndex(null)}
      style={{
        position: "relative",
        height,
        width: "100%",
        cursor: n > 1 ? "crosshair" : undefined,
        ...baseFont,
      }}
    >
      {/* y 轴刻度：几何必须与下方 svg 的绘图带（top=6/bottom=26）严格对齐，
          否则 0 刻度会掉进 x 轴标签区（原型阶段踩过的坑）。 */}
      {showGrid &&
        tickValues.map((v, i) => (
          <div
            key={i}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: `calc(6px + (100% - 32px) * ${i / ticks})`,
              height: 1,
              backgroundColor: i === 0 ? neutral[200] : neutral[100],
            }}
          >
            <span
              style={{
                position: "absolute",
                left: 0,
                top: -8,
                width: leftPad - 6,
                fontSize: fontSize.xs,
                color: neutral[500],
                textAlign: "right",
                fontVariantNumeric: "tabular-nums",
                whiteSpace: "nowrap",
              }}
            >
              {format(v)}
            </span>
          </div>
        ))}

      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden
        style={{
          position: "absolute",
          left: leftPad,
          right: rightPad,
          top: 6,
          bottom: 26,
          width: `calc(100% - ${leftPad + rightPad}px)`,
          height: `calc(100% - 32px)`,
          overflow: "visible",
        }}
      >
        <defs>
          {visible.map((s, si) => {
            if (!s.area) return null;
            const color = s.color ?? PALETTE[si % PALETTE.length];
            return (
              <linearGradient key={s.key} id={`${gradId}-${si}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.26} />
                <stop offset="100%" stopColor={color} stopOpacity={0.02} />
              </linearGradient>
            );
          })}
        </defs>
        {visible.map((s, si) => {
          const color = s.color ?? PALETTE[si % PALETTE.length];
          const pts = s.values
            .map((v, i) => (v === null ? null : `${xAt(i)},${yAt(v)}`))
            .filter((p): p is string => p !== null);
          if (pts.length === 0) return null;
          const d = `M ${pts.join(" L ")}`;
          const firstIdx = s.values.findIndex((v) => v !== null);
          const lastIdx = s.values.length - 1 - [...s.values].reverse().findIndex((v) => v !== null);
          return (
            <g key={s.key}>
              {s.area && (
                <path
                  d={`M ${xAt(firstIdx)},100 L ${pts.join(" L ")} L ${xAt(lastIdx)},100 Z`}
                  fill={`url(#${gradId}-${si})`}
                  stroke="none"
                />
              )}
              <path
                d={d}
                stroke={color}
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          );
        })}
      </svg>

      {/* 末点圆点 + 末值标签（HTML 层，保证不被 viewBox 拉伸） */}
      {showLastValue &&
        visible.map((s, si) => {
          const color = s.color ?? PALETTE[si % PALETTE.length];
          const lastIdx = s.values.length - 1 - [...s.values].reverse().findIndex((v) => v !== null);
          const v = s.values[lastIdx];
          if (v === null || lastIdx < 0) return null;
          return (
            <div
              key={`dot-${s.key}`}
              title={`${s.name}: ${format(v)}`}
              style={{
                position: "absolute",
                left: `calc(${leftPad}px + (100% - ${leftPad + rightPad}px) * ${xAt(lastIdx) / 100})`,
                bottom: `calc(26px + (100% - 32px) * ${yAt(v) / 100})`,
                transform: "translate(-50%, 50%)",
                display: "flex",
                alignItems: "center",
                gap: 3,
                whiteSpace: "nowrap",
                pointerEvents: "none",
              }}
            >
              <span style={{ width: 7, height: 7, borderRadius: "50%", backgroundColor: color, flexShrink: 0 }} />
              {si === 0 && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500], fontVariantNumeric: "tabular-nums" }}>
                  {format(v)}
                </span>
              )}
            </div>
          );
        })}

      {/* x 轴标签：首点左锚、末点右锚、其余居中；与末点贴太近的步长标签丢弃，
          否则会渲染成「10-29-30」两个文字压在一起（原型阶段踩过的坑）。 */}
      <div aria-hidden style={{ position: "absolute", left: leftPad, right: rightPad, bottom: 0, height: 20 }}>
        {labels.map((lb, i) => {
          const isLast = i === n - 1;
          const nearLast = n - 1 - i < Math.ceil(labelStep / 2);
          const show = isLast || (i % labelStep === 0 && !nearLast);
          if (!show) return null;
          return (
            <span
              key={i}
              style={{
                position: "absolute",
                left: isLast ? "100%" : i === 0 ? "0%" : `${xAt(i)}%`,
                transform: isLast ? "translateX(-100%)" : i === 0 ? "none" : "translateX(-50%)",
                fontSize: fontSize.xs,
                color: neutral[500],
                whiteSpace: "nowrap",
              }}
            >
              {lb}
            </span>
          );
        })}
      </div>

      {/* 悬浮指示：竖线 + 各系列圆点 + 数值 tooltip（鼠标/触摸指针按下移动均可触发） */}
      {activeIndex !== null && (
        <>
          <span
            data-testid={`${testId}-hover-line`}
            aria-hidden
            style={{
              position: "absolute",
              left: `calc(${leftPad}px + (100% - ${leftPad + rightPad}px) * ${activeX / 100})`,
              top: 6,
              bottom: 26,
              width: 1,
              backgroundColor: neutral[300],
              opacity: 0.8,
              pointerEvents: "none",
              zIndex: 2,
            }}
          />
          {visible.map((s, si) => {
            const v = s.values[activeIndex];
            if (v === null || v === undefined) return null;
            const color = s.color ?? PALETTE[si % PALETTE.length];
            return (
              <span
                key={`hover-dot-${s.key}`}
                aria-hidden
                style={{
                  position: "absolute",
                  left: `calc(${leftPad}px + (100% - ${leftPad + rightPad}px) * ${activeX / 100})`,
                  bottom: `calc(26px + (100% - 32px) * ${yAt(v) / 100})`,
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  backgroundColor: color,
                  border: `1.5px solid var(--color-surface)`,
                  transform: "translate(-50%, 50%)",
                  pointerEvents: "none",
                  zIndex: 4,
                }}
              />
            );
          })}
          <div
            data-testid={`${testId}-tooltip`}
            style={{
              position: "absolute",
              left: `calc(${leftPad}px + (100% - ${leftPad + rightPad}px) * ${activeX / 100})`,
              top: 4,
              transform:
                activeX > 50
                  ? "translateX(calc(-100% - 10px))"
                  : "translateX(10px)",
              zIndex: 10,
              minWidth: 112,
              maxWidth: 240,
              padding: `${space.xs + 2}px ${space.sm}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              boxShadow: shadow.md,
              pointerEvents: "none",
              ...baseFont,
            }}
          >
            <div
              style={{
                fontSize: fontSize.xs,
                color: neutral[500],
                marginBottom: 4,
                whiteSpace: "nowrap",
              }}
            >
              {labels[activeIndex]}
            </div>
            {visible.map((s, si) => {
              const color = s.color ?? PALETTE[si % PALETTE.length];
              const v = s.values[activeIndex];
              return (
                <div
                  key={`tooltip-${s.key}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: fontSize.xs,
                    lineHeight: 1.6,
                    whiteSpace: "nowrap",
                  }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      backgroundColor: color,
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ color: neutral[500], flex: 1 }}>{s.name}</span>
                  <span
                    style={{
                      color: neutral[800],
                      fontWeight: 600,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {v === null || v === undefined ? "—" : format(v)}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/** 图例。 */
export function Legend({ items }: { items: { name: string; color: string }[] }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: `${space.xs}px ${space.md}px`,
        ...baseFont,
      }}
    >
      {items.map((it) => (
        <span key={it.name} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span aria-hidden style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: it.color, flexShrink: 0 }} />
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{it.name}</span>
        </span>
      ))}
    </div>
  );
}

/* ============================================================
 * 五、柱状图（分组 / 堆叠）
 * ============================================================ */

export interface BarSeries {
  key: string;
  name: string;
  values: number[];
  color: string;
}

export interface BarChartProps {
  labels: string[];
  series: BarSeries[];
  mode?: "group" | "stack";
  height?: number;
  format?: (v: number) => string;
  testId?: string;
  ariaLabel?: string;
  showTotal?: boolean;
}

/** 分组柱 / 堆叠柱（HTML flex + 百分比高度，宽度自适应用 flex）。 */
export function BarChart({
  labels,
  series,
  mode = "group",
  height = 220,
  format = fmtCompact,
  testId = "bar-chart",
  ariaLabel,
  showTotal = false,
}: BarChartProps) {
  const n = labels.length;
  if (n === 0 || series.length === 0) return <EmptyChart height={height} />;
  const max =
    mode === "stack"
      ? Math.max(...labels.map((_, i) => series.reduce((a, s) => a + (s.values[i] ?? 0), 0)), 1)
      : Math.max(...series.flatMap((s) => s.values), 1);
  const Y_PAD = 44;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `${mode === "stack" ? "堆叠" : "分组"}柱状图，共 ${n} 组`}
      style={{ display: "flex", flexDirection: "column", gap: space.sm, ...baseFont }}
    >
      <div style={{ position: "relative", height, paddingLeft: Y_PAD }}>
        {/* 横向网格 + y 轴刻度（刻度和网格是同一层，保证 0 刻度贴底） */}
        {ticks.map((t) => (
          <div
            key={t}
            aria-hidden
            style={{
              position: "absolute",
              left: Y_PAD,
              right: 0,
              bottom: `${t * 100}%`,
              height: 1,
              backgroundColor: t === 0 ? neutral[200] : neutral[100],
            }}
          >
            <span
              style={{
                position: "absolute",
                left: -Y_PAD,
                top: -8,
                width: Y_PAD - 8,
                textAlign: "right",
                fontSize: fontSize.xs,
                color: neutral[500],
                fontVariantNumeric: "tabular-nums",
                whiteSpace: "nowrap",
              }}
            >
              {format(max * t)}
            </span>
          </div>
        ))}
        {/* 柱体 */}
        <div
          style={{
            position: "absolute",
            left: Y_PAD,
            right: 0,
            top: 0,
            bottom: 0,
            display: "flex",
            alignItems: "flex-end",
            gap: 4,
          }}
        >
          {labels.map((label, i) => {
            if (mode === "stack") {
              const total = series.reduce((a, s) => a + (s.values[i] ?? 0), 0);
              return (
                <div
                  key={label}
                  title={`${label}: ${format(total)}`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: "100%",
                    display: "flex",
                    flexDirection: "column-reverse",
                    justifyContent: "flex-start",
                    position: "relative",
                  }}
                >
                  {series.map((s) => {
                    const v = s.values[i] ?? 0;
                    return (
                      <div
                        key={s.key}
                        style={{
                          height: `${(v / max) * 100}%`,
                          backgroundColor: s.color,
                          borderRadius: 2,
                          minHeight: v > 0 ? 2 : 0,
                        }}
                      />
                    );
                  })}
                  {/* 总量标签只在柱子够宽时显示 */}
                  {showTotal && total > 0 && n <= 14 && (
                    <span
                      title={`${label} 合计 ${format(total)}`}
                      style={{
                        position: "absolute",
                        bottom: `calc(${(total / max) * 100}% + 2px)`,
                        left: "50%",
                        transform: "translateX(-50%)",
                        fontSize: 12,
                        color: neutral[500],
                        whiteSpace: "nowrap",
                        fontVariantNumeric: "tabular-nums",
                        pointerEvents: "none",
                      }}
                    >
                      {format(total)}
                    </span>
                  )}
                </div>
              );
            }
            return (
              <div
                key={label}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: "100%",
                  display: "flex",
                  alignItems: "flex-end",
                  gap: 2,
                  position: "relative",
                }}
              >
                {series.map((s) => {
                  const v = s.values[i] ?? 0;
                  return (
                    <div
                      key={s.key}
                      title={`${s.name} · ${label}: ${format(v)}`}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: `${(v / max) * 100}%`,
                        backgroundColor: s.color,
                        borderRadius: "4px 4px 0 0",
                        minHeight: v > 0 ? 2 : 0,
                      }}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
      {/* x 轴标签：绝对定位而非 flex 均分 —— 均分给每格只有柱宽，标签一长就被截成「1…」 */}
      <div aria-hidden style={{ position: "relative", height: 16, marginLeft: Y_PAD, marginRight: -2 }}>
        {labels.map((label, i) => {
          const step = Math.max(1, Math.ceil(n / 8));
          const isLast = i === n - 1;
          const nearLast = n - 1 - i < Math.ceil(step / 2);
          const show = isLast || (i % step === 0 && !nearLast);
          if (!show) return null;
          const pct = n <= 1 ? 50 : ((i + 0.5) / n) * 100;
          return (
            <span
              key={label}
              style={{
                position: "absolute",
                left: isLast ? "100%" : i === 0 ? "0%" : `${pct}%`,
                transform: isLast ? "translateX(-100%)" : i === 0 ? "none" : "translateX(-50%)",
                fontSize: fontSize.xs,
                color: neutral[500],
                whiteSpace: "nowrap",
              }}
            >
              {label}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================
 * 六、环形图
 * ============================================================ */

export interface DonutSlice {
  key: string;
  name: string;
  value: number;
  color?: string;
}

export interface DonutChartProps {
  slices: DonutSlice[];
  centerValue?: string;
  centerLabel?: string;
  size?: number;
  thickness?: number;
  format?: (v: number) => string;
  testId?: string;
  ariaLabel?: string;
}

/** 环形图（SVG circle + strokeDasharray，避免手算弧长）。 */
export function DonutChart({
  slices,
  centerValue,
  centerLabel,
  size = 156,
  thickness = 0.32,
  format = fmtCompact,
  testId = "donut-chart",
  ariaLabel,
}: DonutChartProps) {
  const filtered = slices.filter((s) => s.value > 0);
  const total = filtered.reduce((a, s) => a + s.value, 0);
  if (total <= 0) return <EmptyChart height={size} title="没有构成数据" />;

  const r = 50;
  const circumference = 2 * Math.PI * r;
  const inner = r * (1 - thickness);
  let acc = 0;

  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `环形图，共 ${filtered.length} 个分片`}
      style={{ display: "flex", alignItems: "center", gap: space.lg, flexWrap: "wrap", ...baseFont }}
    >
      <div style={{ position: "relative", width: size, height: size, flexShrink: 0 }}>
        <svg viewBox="0 0 120 120" style={{ width: "100%", height: "100%" }} aria-hidden>
          <circle cx="60" cy="60" r={r} fill="none" stroke={neutral[100]} strokeWidth={r * thickness} />
          {filtered.map((s, i) => {
            const color = s.color ?? PALETTE[i % PALETTE.length];
            const frac = s.value / total;
            const dash = `${frac * circumference} ${circumference}`;
            const offset = -acc * circumference;
            acc += frac;
            return (
              <circle
                key={s.key}
                cx="60"
                cy="60"
                r={r}
                fill="none"
                stroke={color}
                strokeWidth={r * thickness}
                strokeDasharray={dash}
                strokeDashoffset={offset}
                strokeLinecap="butt"
                transform="rotate(-90 60 60)"
              />
            );
          })}
          <circle cx="60" cy="60" r={inner} fill="var(--color-surface)" />
        </svg>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 1,
            pointerEvents: "none",
          }}
        >
          <span
            style={{
              fontSize: 19,
              fontWeight: 650,
              color: neutral[900],
              lineHeight: 1.1,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {centerValue ?? format(total)}
          </span>
          {centerLabel && <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{centerLabel}</span>}
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: space.sm, minWidth: 0, flex: 1 }}>
        {slices.map((s, i) => {
          const frac = total > 0 ? s.value / total : 0;
          return (
            <div key={s.key} style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
              <span
                aria-hidden
                style={{
                  width: 9,
                  height: 9,
                  borderRadius: 2,
                  backgroundColor: s.color ?? PALETTE[i % PALETTE.length],
                  flexShrink: 0,
                }}
              />
              <span
                style={{
                  fontSize: fontSize.sm,
                  color: neutral[700],
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {s.name}
              </span>
              <span style={{ fontSize: fontSize.sm, color: neutral[500], fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
                {format(s.value)}
              </span>
              <span
                style={{
                  fontSize: fontSize.xs,
                  color: neutral[500],
                  width: 38,
                  textAlign: "right",
                  fontVariantNumeric: "tabular-nums",
                  flexShrink: 0,
                }}
              >
                {fmtPct(frac, 0)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================
 * 七、排行条 / 迷你折线 / 热力图 / 漏斗 / 堆叠状态条
 * ============================================================ */

export interface RankItem {
  key: string;
  name: string;
  value: number;
  display?: string;
  meta?: string;
  color?: string;
}

/** 横向排行条。 */
export function RankBar({
  items,
  format = fmtCompact,
  max,
  testId = "rank-bar",
  ariaLabel,
  /** 点击某条排行（传 key）——用于「点团队名跳转到该团队详情」。缺省 = 纯展示。 */
  onItemClick,
}: {
  items: RankItem[];
  format?: (v: number) => string;
  max?: number;
  testId?: string;
  ariaLabel?: string;
  onItemClick?: (key: string) => void;
}) {
  if (items.length === 0) return <EmptyChart height={120} title="没有可排行的数据" />;
  const peak = Math.max(max ?? 0, ...items.map((i) => i.value), 1);

  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `排行条，共 ${items.length} 项`}
      style={{ display: "flex", flexDirection: "column", gap: space.md, ...baseFont }}
    >
      {items.map((it, i) => {
        const color = it.color ?? PALETTE[i % PALETTE.length];
        return (
          <div
            key={it.key}
            data-testid="rank-item"
            data-key={it.key}
            {...(onItemClick
              ? {
                  role: "button",
                  tabIndex: 0,
                  onClick: () => onItemClick(it.key),
                  onKeyDown: (e: React.KeyboardEvent) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onItemClick(it.key);
                    }
                  },
                }
              : {})}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              minWidth: 0,
              cursor: onItemClick ? "pointer" : undefined,
            }}
          >
            <div style={{ display: "flex", alignItems: "baseline", gap: space.sm, minWidth: 0 }}>
              <span
                style={{
                  fontSize: fontSize.xs,
                  fontWeight: 700,
                  color: i < 3 ? color : neutral[500],
                  width: 12,
                  flexShrink: 0,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {i + 1}
              </span>
              <span
                style={{
                  fontSize: fontSize.md,
                  color: neutral[800],
                  fontWeight: i === 0 ? 600 : 500,
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {it.name}
              </span>
              <span
                style={{
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  color: neutral[700],
                  fontVariantNumeric: "tabular-nums",
                  flexShrink: 0,
                }}
              >
                {it.display ?? format(it.value)}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <div style={{ flex: 1, height: 7, borderRadius: radius.pill, backgroundColor: neutral[100], overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.max(1.5, (it.value / peak) * 100)}%`,
                    height: "100%",
                    borderRadius: radius.pill,
                    backgroundColor: color,
                    opacity: i === 0 ? 1 : 0.82,
                  }}
                />
              </div>
              {it.meta && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap", flexShrink: 0 }}>
                  {it.meta}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 迷你趋势线（指标卡内的 sparkline）。 */
export function Sparkline({
  values,
  color = CHART_COLORS.tasksCreated,
  height = 30,
  showArea = true,
  testId = "sparkline",
  ariaLabel,
}: {
  values: number[];
  color?: string;
  height?: number;
  showArea?: boolean;
  testId?: string;
  ariaLabel?: string;
}) {
  const vals = values.filter((v) => Number.isFinite(v));
  if (vals.length < 2) return <div style={{ height }} />;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * 100},${100 - ((v - min) / span) * 100}`);
  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `迷你趋势（${vals.length} 个点）`}
      style={{ height, width: "100%", marginTop: 2 }}
    >
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" style={{ width: "100%", height: "100%" }} aria-hidden>
        {showArea && <path d={`M 0,100 L ${pts.join(" L ")} L 100,100 Z`} fill={color} fillOpacity={0.12} stroke="none" />}
        <path d={`M ${pts.join(" L ")}`} stroke={color} strokeWidth={1.4} fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

export interface HeatRow {
  key: string;
  name: string;
  values: (number | null)[];
}

/** 热力图（行 = 团队/成员，列 = 日期）。 */
export function Heatmap({
  columns,
  rows,
  max,
  cell = 9,
  labelWidth = 108,
  testId = "heatmap",
  ariaLabel,
  columnLabelStep = 10,
  cellGap = 2,
  /** 点击行名（传 row.key）——用于「点团队名跳转到该团队详情」。缺省 = 纯展示。 */
  onRowClick,
}: {
  columns: string[];
  rows: HeatRow[];
  max?: number;
  cell?: number;
  labelWidth?: number;
  onRowClick?: (key: string) => void;
  testId?: string;
  ariaLabel?: string;
  columnLabelStep?: number;
  cellGap?: number;
}) {
  if (rows.length === 0 || columns.length === 0) return <EmptyChart height={120} title="没有热力数据" />;
  const peak = Math.max(max ?? 0, ...rows.flatMap((r) => r.values.filter((v): v is number => v !== null)), 1);

  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `热力图，${rows.length} 行 × ${columns.length} 列`}
      style={{ display: "flex", flexDirection: "column", gap: 4, overflowX: "auto", ...baseFont }}
    >
      {rows.map((row) => (
        <div key={row.key} style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          {onRowClick ? (
            <button
              type="button"
              aria-label={`查看 ${row.name} 团队详情`}
              title={`查看 ${row.name} 团队详情`}
              onClick={() => onRowClick(row.key)}
              style={{
                width: labelWidth,
                flexShrink: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "3px 8px",
                borderRadius: radius.sm,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[700],
                fontSize: fontSize.xs,
                fontWeight: 500,
                cursor: "pointer",
                fontFamily: fontFamily.body,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                textAlign: "left",
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{row.name}</span>
              <span aria-hidden style={{ marginLeft: "auto", color: neutral[400], flexShrink: 0 }}>
                ›
              </span>
            </button>
          ) : (
            <div
              style={{
                width: labelWidth,
                flexShrink: 0,
                fontSize: fontSize.xs,
                color: neutral[600],
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={row.name}
            >
              {row.name}
            </div>
          )}
          <div style={{ display: "flex", gap: cellGap, flexShrink: 0 }}>
            {row.values.map((v, i) => {
              const ratio = v === null || v === 0 ? 0 : Math.min(1, v / peak);
              const alpha = v === null ? 0 : v === 0 ? 0.06 : 0.16 + 0.8 * ratio;
              return (
                <div
                  key={`${row.key}-${i}`}
                  title={`${row.name} · ${columns[i]}: ${v === null ? "无数据" : v}`}
                  style={{
                    width: cell,
                    height: cell,
                    borderRadius: 2,
                    backgroundColor: v === null ? "transparent" : CHART_COLORS.tasksCreated,
                    opacity: alpha,
                    border: v === null ? `1px dashed ${neutral[200]}` : "none",
                    boxSizing: "border-box",
                  }}
                />
              );
            })}
          </div>
        </div>
      ))}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 2 }}>
        <div style={{ width: labelWidth, flexShrink: 0 }} />
        <div style={{ display: "flex", gap: cellGap, flexShrink: 0 }}>
          {columns.map((c, i) => (
            <div key={c} style={{ width: cell, fontSize: 12, color: neutral[500], whiteSpace: "nowrap", overflow: "visible" }}>
              {i % columnLabelStep === 0 ? c.slice(5) : ""}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface FunnelStageView {
  key: string;
  name: string;
  value: number;
  retention: number;
  color?: string;
}

/** 漏斗（任务生命周期）。 */
export function Funnel({
  stages,
  testId = "funnel",
  ariaLabel,
  format = fmtInt,
}: {
  stages: FunnelStageView[];
  testId?: string;
  ariaLabel?: string;
  format?: (v: number) => string;
}) {
  if (stages.length === 0) return <EmptyChart height={140} title="没有漏斗数据" />;
  const peak = Math.max(...stages.map((s) => s.value), 1);
  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `漏斗，共 ${stages.length} 个阶段`}
      style={{ display: "flex", flexDirection: "column", gap: space.sm, ...baseFont }}
    >
      {stages.map((s, i) => {
        const color = s.color ?? PALETTE[i % PALETTE.length];
        return (
          <div key={s.key} data-testid="funnel-stage" data-stage={s.key} style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
            <span style={{ width: 66, flexShrink: 0, fontSize: fontSize.sm, color: neutral[600], whiteSpace: "nowrap" }}>{s.name}</span>
            <div style={{ flex: 1, minWidth: 0, height: 26, display: "flex", alignItems: "center" }}>
              <div
                style={{
                  width: `${Math.max(12, (s.value / peak) * 100)}%`,
                  height: 24,
                  borderRadius: radius.sm,
                  backgroundColor: color,
                  opacity: 0.9 - i * 0.08,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "flex-end",
                  paddingRight: space.sm,
                  minWidth: 54,
                  boxSizing: "border-box",
                }}
              >
                <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: "#FFFFFF", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                  {format(s.value)}
                </span>
              </div>
            </div>
            {/* 留存率列宽 52：三位数百分比（100%）在 44px 里会被右侧裁掉（原型阶段踩过的坑） */}
            <span
              style={{
                width: 52,
                flexShrink: 0,
                textAlign: "right",
                fontSize: fontSize.xs,
                color: neutral[500],
                fontVariantNumeric: "tabular-nums",
                paddingRight: 2,
              }}
            >
              {fmtPct(s.retention, 0)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** 堆叠状态条（任务七态分布等）。 */
export function StackedBar({
  segments,
  height = 10,
  testId = "stacked-bar",
  ariaLabel,
}: {
  segments: { key: string; name: string; value: number; color: string }[];
  height?: number;
  testId?: string;
  ariaLabel?: string;
}) {
  const total = segments.reduce((a, s) => a + s.value, 0);
  if (total <= 0) return <div style={{ height, backgroundColor: neutral[100], borderRadius: radius.pill }} />;
  return (
    <div
      data-testid={testId}
      role="img"
      aria-label={ariaLabel ?? `状态分布条，共 ${segments.length} 段`}
      style={{ display: "flex", width: "100%", height, overflow: "hidden", borderRadius: radius.pill, backgroundColor: neutral[100] }}
    >
      {segments.map((s) => (
        <div
          key={s.key}
          title={`${s.name}: ${s.value}`}
          style={{ width: `${(s.value / total) * 100}%`, backgroundColor: s.color, minWidth: s.value > 0 ? 2 : 0 }}
        />
      ))}
    </div>
  );
}
