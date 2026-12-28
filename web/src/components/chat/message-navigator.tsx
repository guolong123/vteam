/**
 * MessageNavigator：会话消息的右侧悬浮快速定位条
 * =============================================
 * 长会话（成员视角动辄几十轮、上百条消息）里，用户想回到「某次派发/某条结论」只能靠滚轮盲找。
 * 本组件在消息列表右侧画一条**位置刻度轨**：
 *
 * - 每个锚点 = 一条消息，纵向位置按其在内容里的真实偏移等比映射；
 * - **hover 刻度** → 浮出该消息的摘要卡片（谁说的 + 前若干字）；
 * - **点击刻度** → 平滑滚动到该消息；
 * - 轨道上高亮「当前视口所在」的消息，滚动时实时更新。
 *
 * 实现要点（为什么这么做）：
 * 1. 位置用 `getBoundingClientRect` + `scrollTop` 实时量取，而不是假设等距 ——
 *    消息高度差异极大（一句结论 vs 一屏工具输出），等距刻度会指错位置。
 * 2. 监听容器 scroll / resize 与内容变化（ResizeObserver），否则图片/代码块
 *    异步撑高后刻度会漂移。
 * 3. 刻度只渲染可见范围（曜点数量上限 MAX_MARKS），避免上千条消息时 DOM 爆炸。
 *
 * @module components/chat/message-navigator
 */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fontSize, neutral, radius, shadow, space } from "@/src/theme/tokens";

export interface MessageNavAnchor {
  /** 消息 id（对应 DOM 上的 `data-msg-nav-id`）。 */
  id: string;
  /** 摘要文本（hover 卡片展示）。 */
  label: string;
  /** 作者展示名（空 = 用户自己）。 */
  author?: string;
  /** 角色：用于刻度配色（user 锚点更醒目）。 */
  role: "user" | "agent" | "system" | "external";
}

export interface MessageNavigatorProps {
  /** 消息列表滚动容器。 */
  scrollRef: React.RefObject<HTMLDivElement | null>;
  anchors: MessageNavAnchor[];
  /** 依赖项：消息数量/内容变化时触发重新量取。 */
  measureKey?: unknown;
  /** 整理模式：轨道支持拖拽框选时间范围（点击跳转禁用）。 */
  selectionMode?: boolean;
  /** 当前选中的消息 id，用于高亮刻度。 */
  selectedIds?: Set<string>;
  /** 拖拽框选结束回调：区间两端的消息 id（按消息顺序）。 */
  onBrush?: (startId: string, endId: string) => void;
}

/** 刻度数量上限（超出则按比例抽样，保证轨道可读且 DOM 不爆）。 */
const MAX_MARKS = 120;

interface Mark {
  id: string;
  /** 0..1 的纵向比例。 */
  ratio: number;
  role: MessageNavAnchor["role"];
}

const ROLE_COLOR: Record<MessageNavAnchor["role"], string> = {
  user: "var(--color-accent-text)",
  agent: "#94A3B8",
  system: "#CBD5E1",
  external: "#A78BFA",
};

export function MessageNavigator({
  scrollRef,
  anchors,
  measureKey,
  selectionMode = false,
  selectedIds,
  onBrush,
}: MessageNavigatorProps) {
  const [marks, setMarks] = useState<Mark[]>([]);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  /** 拖拽框选中：起点索引 + 当前终点索引。 */
  const [brush, setBrush] = useState<{ start: number; end: number } | null>(
    null,
  );
  const brushStartRef = useRef<number | null>(null);
  const hoverTimer = useRef<number | null>(null);
  /**
   * 浏览器滚动条宽度：导航轨道必须**让开它**，否则刻度和滚动条叠在一起
   * （用户实测：「这个滚动条和刻度放一起了」）。
   * macOS 的 overlay 滚动条宽度为 0，Windows/Linux 通常 15~17px，
   * 所以动态量 `offsetWidth - clientWidth` 而不是写死。
   */
  const [scrollbarWidth, setScrollbarWidth] = useState(0);

  const anchorById = useMemo(() => {
    const m = new Map<string, MessageNavAnchor>();
    for (const a of anchors) m.set(a.id, a);
    return m;
  }, [anchors]);

  /** 量取每条锚点消息在内容里的纵向比例。 */
  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el || anchors.length === 0) {
      setMarks([]);
      return;
    }
    const containerRect = el.getBoundingClientRect();
    const scrollOffset = el.scrollTop;
    const total = el.scrollHeight || 1;
    const raw: Mark[] = [];
    for (const a of anchors) {
      const node = el.querySelector<HTMLElement>(`[data-msg-nav-id="${a.id}"]`);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const top = rect.top - containerRect.top + scrollOffset;
      raw.push({
        id: a.id,
        ratio: Math.min(1, Math.max(0, top / total)),
        role: a.role,
      });
    }
    // 超出上限按比例抽样（保留首尾与均匀分布，避免密集区糊成一条）
    if (raw.length > MAX_MARKS) {
      const step = raw.length / MAX_MARKS;
      const sampled: Mark[] = [];
      for (let i = 0; i < MAX_MARKS; i += 1) {
        const m = raw[Math.min(raw.length - 1, Math.round(i * step))];
        if (m && sampled[sampled.length - 1]?.id !== m.id) sampled.push(m);
      }
      setMarks(sampled);
    } else {
      setMarks(raw);
    }
  }, [anchors, scrollRef]);

  /** 更新「当前视口所在消息」（取视口上方第一条可见锚点）。 */
  const updateActive = useCallback(() => {
    const el = scrollRef.current;
    if (!el || anchors.length === 0) return;
    const probe = el.getBoundingClientRect().top + 64;
    let current: string | null = null;
    for (const a of anchors) {
      const node = el.querySelector<HTMLElement>(`[data-msg-nav-id="${a.id}"]`);
      if (!node) continue;
      if (node.getBoundingClientRect().top <= probe) current = a.id;
      else break;
    }
    setActiveId(current);
  }, [anchors, scrollRef]);

  // 最新回调 ref：观察器/滚动监听常驻，不随父组件 anchors 每次变动而重建
  const measureRef = useRef(measure);
  const updateActiveRef = useRef(updateActive);
  measureRef.current = measure;
  updateActiveRef.current = updateActive;
  /** rAF 合批：一帧内无论多少次 MutationObserver/ResizeObserver 回调，最多量一次。 */
  const measureRaf = useRef<number | null>(null);

  useEffect(() => {
    measure();
    updateActive();
  }, [measure, updateActive, measureKey]);

  // hover 延迟定时器在卸载时清理，避免 setState on unmounted component
  useEffect(
    () => () => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    },
    [],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const calc = () => setScrollbarWidth(el.offsetWidth - el.clientWidth);
    calc();
    const ro = new ResizeObserver(calc);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const scheduleMeasure = () => {
      if (measureRaf.current !== null) return;
      measureRaf.current = window.requestAnimationFrame(() => {
        measureRaf.current = null;
        measureRef.current();
      });
    };
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        updateActiveRef.current();
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    // 内容异步撑高（图片、代码块、流式追加）也要重算；rAF 合批避免流式文本每次 mutation 都全量量取
    const mo = new MutationObserver(scheduleMeasure);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
      if (measureRaf.current !== null) {
        window.cancelAnimationFrame(measureRaf.current);
        measureRaf.current = null;
      }
      ro.disconnect();
      mo.disconnect();
    };
  }, [scrollRef]);

  const jumpTo = useCallback(
    (id: string) => {
      const el = scrollRef.current;
      const node = el?.querySelector<HTMLElement>(`[data-msg-nav-id="${id}"]`);
      if (!el || !node) return;
      const top =
        node.getBoundingClientRect().top -
        el.getBoundingClientRect().top +
        el.scrollTop -
        24;
      el.scrollTo({ top, behavior: "smooth" });
      setActiveId(id);
    },
    [scrollRef],
  );

  if (anchors.length < 6) return null;

  const hovered = hoveredId ? anchorById.get(hoveredId) : null;
  /**
   * 集中轨道参数（DSH 风格）。
   *
   * 原本按消息真实位置把刻度铺满整个高度 ⇒ 稀疏分散、且间距随内容高度剧烈变化，
   * 视觉上不像「导航条」而像随机噪点（用户反馈）。改成：
   * - 轨道**固定高度**（不超过 340px），垂直居中；
   * - 刻度在轨道内**等距密排**（步长 8px，条数多时自动压缩到 4px）；
   * - 命中区放大到 10px，视觉刻度保持 2px —— 既要好点，又不能显笨重。
   */
  const hoverIndex = hoveredId
    ? marks.findIndex((m) => m.id === hoveredId)
    : -1;
  const trackHeight = Math.min(340, Math.max(80, marks.length * 8));
  const gap =
    marks.length > 1
      ? Math.min(8, Math.max(4, (trackHeight - 10) / (marks.length - 1)))
      : 8;
  /** 预览卡片跟随 hover 刻度的纵向位置（并夹在轨道范围内）。 */
  const hoverPreviewTop =
    hoverIndex >= 0
      ? Math.max(40, Math.min(trackHeight - 40, hoverIndex * gap))
      : 0;

  /** 拖拽框选：把指针 y 位置换算成轨道刻度索引。 */
  const indexFromPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    return Math.max(0, Math.min(marks.length - 1, Math.round(y / gap)));
  };
  const onBrushPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!selectionMode || marks.length === 0) return;
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    setHoveredId(null);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 合成事件/边缘浏览器不支持捕获时忽略：拖动仍由容器上的 pointermove 处理
    }
    const i = indexFromPointer(e);
    brushStartRef.current = i;
    setBrush({ start: i, end: i });
  };
  const onBrushPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (brushStartRef.current === null) return;
    const i = indexFromPointer(e);
    setBrush({ start: brushStartRef.current, end: i });
  };
  const onBrushPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (brushStartRef.current === null) return;
    const end = indexFromPointer(e);
    const start = brushStartRef.current;
    brushStartRef.current = null;
    setBrush(null);
    const a = marks[Math.min(start, end)];
    const b = marks[Math.max(start, end)];
    if (a && b) onBrush?.(a.id, b.id);
  };

  return (
    <div
      data-testid="message-navigator"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => {
        setVisible(false);
        setHoveredId(null);
      }}
      onPointerDown={onBrushPointerDown}
      onPointerMove={onBrushPointerMove}
      onPointerUp={onBrushPointerUp}
      onPointerCancel={() => {
        brushStartRef.current = null;
        setBrush(null);
      }}
      title={selectionMode ? "拖动框选时间范围" : undefined}
      style={{
        position: "absolute",
        // 集中居中：轨道只占中间一段高度（DSH 风格），不再撑满整列
        top: "50%",
        transform: "translateY(-50%)",
        height: trackHeight,
        /**
         * 让开浏览器滚动条（+6px 视觉间距）。
         * 取 `max(scrollbarWidth, 12)`：macOS 的 overlay 滚动条量出来是 0，
         * 但用户接了鼠标/系统设了「始终显示滚动条」时仍会占 15px ——
         * 保底 12px 偏移保证任何平台轨道都不会压在滚动条上。
         */
        right: Math.max(scrollbarWidth, 12) + 6,
        // 整理模式加宽到 30px，方便拖动框选；平时 22px 保持轻量
        width: selectionMode ? 30 : 22,
        cursor: selectionMode ? "crosshair" : undefined,
        touchAction: selectionMode ? "none" : undefined,
        zIndex: 20,
      }}
    >
      {selectionMode && (
        <span
          style={{
            position: "absolute",
            top: -22,
            right: 0,
            fontSize: 12,
            color: "var(--color-accent-text)",
            whiteSpace: "nowrap",
            pointerEvents: "none",
          }}
        >
          拖动框选
        </span>
      )}
      {/* 轨道 */}
      <div
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: "50%",
          width: 2,
          transform: "translateX(-50%)",
          borderRadius: 1,
          backgroundColor: neutral[100],
          opacity: visible ? 1 : 0.55,
          transition: "opacity 120ms ease",
        }}
      />
      {/* 拖拽框选的区间高亮（画在刻度下方） */}
      {brush && (
        <div
          data-testid="message-nav-brush"
          style={{
            position: "absolute",
            left: -2,
            right: -2,
            top: Math.min(brush.start, brush.end) * gap - 4,
            height: Math.abs(brush.start - brush.end) * gap + 18,
            borderRadius: 4,
            backgroundColor: "color-mix(in srgb, var(--color-primary) 18%, transparent)",
            border: "1px solid color-mix(in srgb, var(--color-primary) 55%, transparent)",
            pointerEvents: "none",
          }}
        />
      )}
      {marks.map((m, i) => {
        const isActive = m.id === activeId;
        const isHovered = m.id === hoveredId;
        const isSelected = !!selectedIds?.has(m.id);
        const inBrush =
          !!brush &&
          i >= Math.min(brush.start, brush.end) &&
          i <= Math.max(brush.start, brush.end);
        return (
          <button
            key={m.id}
            type="button"
            data-testid="message-nav-mark"
            data-role={m.role}
            aria-label={anchorById.get(m.id)?.label ?? ""}
            onMouseEnter={() => {
              if (selectionMode || hoverTimer.current) {
                if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
                return;
              }
              hoverTimer.current = window.setTimeout(
                () => setHoveredId(m.id),
                60,
              );
            }}
            onMouseLeave={() => {
              if (!selectionMode) setHoveredId(null);
            }}
            onClick={() => {
              if (!selectionMode) jumpTo(m.id);
            }}
            style={{
              position: "absolute",
              // 等距密排（DSH 风格）：不再按真实位置分散，而是集中在轨道内均匀铺开，
              // 每 8px 一个刻度；真实位置仅用于 scrollIntoView 跳转。
              top: i * gap,
              left: 0,
              width: "100%",
              // 命中区刻意放大到 10px（视觉刻度仍细），否则鼠标很难对准（用户实测）
              height: 10,
              border: "none",
              padding: 0,
              background: "transparent",
              cursor: selectionMode ? "crosshair" : "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <span
              style={{
                width: isHovered || isActive || isSelected || inBrush ? 14 : 9,
                height: isSelected || inBrush ? 3 : 2,
                borderRadius: 1,
                backgroundColor:
                  isSelected || inBrush
                    ? "var(--color-accent-text)"
                    : ROLE_COLOR[m.role],
                opacity:
                  isActive || isHovered || isSelected || inBrush ? 1 : 0.75,
                transition: "width 100ms ease, opacity 100ms ease",
              }}
            />
          </button>
        );
      })}

      {/* hover 预览卡片（整理模式让位给框选） */}
      {hovered && !selectionMode && (
        <div
          data-testid="message-nav-preview"
          style={{
            position: "absolute",
            right: 24,
            top: hoverPreviewTop,
            transform: "translateY(-50%)",
            width: 260,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[200]}`,
            boxShadow: shadow.md,
            display: "flex",
            flexDirection: "column",
            gap: 4,
            pointerEvents: "none",
          }}
        >
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            {hovered.author || "我"}
          </span>
          <span
            style={{
              fontSize: fontSize.sm,
              color: neutral[700],
              lineHeight: 1.5,
              display: "-webkit-box",
              WebkitLineClamp: 4,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
            }}
          >
            {hovered.label}
          </span>
        </div>
      )}
    </div>
  );
}
