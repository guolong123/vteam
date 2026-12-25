"use client";

/**
 * NotificationBell：顶栏全局通知铃铛（global-notify 前端入口）。
 *
 * - 铃铛 + 未读角标（99+ 封顶）；点击展开下拉面板（PC 悬浮卡片 / 窄屏全屏抽屉）；
 * - 面板页签：全部 / @提及 / 群停止；条目点击 → 标已读 + 跳对应群聊消息锚点；
 * - 「全部已读」与「查看全部 → /notifications」；
 * - SSE `notification.created` 实时到达：仅接受 recipientUserId=当前用户，
 *   未读 +1 并插入列表头部（乐观更新，同时失效查询缓存对账）。
 */
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  globalNotifyApi,
  type NotificationItem,
} from "@/src/api/global-notify";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";
import { useAuthStore } from "@/lib/stores/authStore";
import { useSSE } from "@/hooks/use-sse";


type PanelTab = "all" | "mention" | "group_all_stopped";

const TAB_LABELS: Array<{ key: PanelTab; label: string }> = [
  { key: "all", label: "全部" },
  { key: "mention", label: "@提及" },
  { key: "group_all_stopped", label: "群停止" },
];

function formatTime(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  if (diffMs < 60_000) return "刚刚";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toTimeString().slice(0, 5);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.toTimeString().slice(0, 5)}`;
}

const bellIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.7 21a2 2 0 0 1-3.4 0" />
  </svg>
);

export function NotificationBell() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.user?.id);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PanelTab>("all");
  const rootRef = useRef<HTMLSpanElement>(null);

  const listQuery = useQuery({
    queryKey: ["global-notify", "list", tab],
    queryFn: () =>
      globalNotifyApi.list({
        type: tab === "all" ? undefined : tab,
        limit: 30,
      }),
    enabled: !!userId,
  });

  // SSE 实时：仅接受发给当前用户的通知（乐观插入 + 失效对账）
  useSSE({
    scope: "global",
    enabled: !!userId,
    onEvent: (ev) => {
      if (ev.type !== "notification.created") return;
      const n = (ev.payload as { notification?: NotificationItem & { recipientUserId?: string } })?.notification;
      if (!n || n.recipientUserId !== userId) return;
      queryClient.setQueryData<Record<string, unknown>>(
        ["global-notify", "list", "all"],
        (prev) => {
          if (!prev) return prev;
          const items = (prev.items as NotificationItem[]) ?? [];
          if (items.some((i) => i.id === n.id)) return prev;
          return { ...prev, items: [n as NotificationItem, ...items], unread: (prev.unread as number ?? 0) + 1 };
        },
      );
      void queryClient.invalidateQueries({ queryKey: ["global-notify"] });
    },
  });

  // 点击面板外关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const items = (listQuery.data?.items ?? []) as NotificationItem[];
  const unread = (listQuery.data?.unread ?? 0) as number;

  const markReadMutation = useMutation({
    mutationFn: (ids: string[]) => globalNotifyApi.markRead(ids),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["global-notify"] });
    },
  });

  const handleClickItem = (n: NotificationItem) => {
    if (!n.readAt) markReadMutation.mutate([n.id]);
    setOpen(false);
    // 会话页按 teamId 定位群聊（?c=group:<teamId>）；无团队回落通知中心
    if (n.teamId) {
      router.push(`/chat?c=group:${encodeURIComponent(n.teamId)}`);
    } else {
      router.push("/notifications");
    }
  };

  const panel = (
    <div
      data-testid="notify-panel"
      style={{
        position: "absolute",
        top: "calc(100% + 8px)",
        right: 0,
        zIndex: 1000,
        width: "min(400px, calc(100vw - 24px))",
        maxHeight: "min(560px, calc(100vh - 120px))",
        display: "flex",
        flexDirection: "column",
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.lg,
        boxShadow: shadow.lg,
        overflow: "hidden",
      }}
    >
      {/* 头部：标题 + 全部已读 */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: `${space.md}px ${space.lg}px`, borderBottom: `1px solid ${neutral[100]}` }}>
        <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[900] }}>通知</span>
        {unread > 0 && (
          <button
            type="button"
            data-testid="notify-mark-all"
            onClick={() => markReadMutation.mutate([])}
            style={{ border: "none", background: "none", color: "var(--color-primary)", fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body, padding: 0 }}
          >
            全部已读
          </button>
        )}
      </div>
      {/* 页签 */}
      <div role="tablist" style={{ display: "flex", gap: space.xs, padding: `${space.sm}px ${space.lg}px`, borderBottom: `1px solid ${neutral[100]}` }}>
        {TAB_LABELS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            style={{
              border: "none",
              borderRadius: radius.md,
              padding: "4px 10px",
              fontSize: fontSize.sm,
              fontFamily: fontFamily.body,
              cursor: "pointer",
              fontWeight: tab === t.key ? 600 : 400,
              color: tab === t.key ? "var(--color-primary)" : neutral[500],
              backgroundColor: tab === t.key ? "var(--color-primary-soft, rgba(37,99,235,0.08))" : "transparent",
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      {/* 列表 */}
      <div style={{ flex: 1, overflowY: "auto" }}>
        {items.length === 0 ? (
          <div style={{ padding: `${space.xxl}px ${space.lg}px`, textAlign: "center", color: neutral[400], fontSize: fontSize.sm }}>
            暂无通知
          </div>
        ) : (
          items.map((n) => (
            <button
              key={n.id}
              type="button"
              data-testid="notify-item"
              onClick={() => handleClickItem(n)}
              style={{
                display: "block",
                width: "100%",
                textAlign: "left",
                border: "none",
                borderBottom: `1px solid ${neutral[100]}`,
                backgroundColor: n.readAt ? "transparent" : "var(--color-primary-soft, rgba(37,99,235,0.04))",
                padding: `${space.md}px ${space.lg}px`,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                {!n.readAt && (
                  <span aria-label="未读" style={{ width: 7, height: 7, borderRadius: "50%", backgroundColor: "var(--color-primary)", flexShrink: 0 }} />
                )}
                <span style={{ fontSize: fontSize.sm, fontWeight: n.readAt ? 400 : 600, color: neutral[900], flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {n.title}
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[400], flexShrink: 0 }}>{formatTime(n.createdAt)}</span>
              </div>
              {n.body && (
                <div style={{ marginTop: 2, fontSize: fontSize.xs, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {n.body}
                </div>
              )}
            </button>
          ))
        )}
      </div>
      {/* 底部：查看全部 */}
      <div style={{ borderTop: `1px solid ${neutral[100]}`, padding: `${space.sm}px ${space.lg}px` }}>
        <button
          type="button"
          data-testid="notify-view-all"
          onClick={() => {
            setOpen(false);
            router.push("/notifications");
          }}
          style={{ border: "none", background: "none", color: "var(--color-primary)", fontSize: fontSize.sm, cursor: "pointer", fontFamily: fontFamily.body, padding: 0 }}
        >
          查看全部 →
        </button>
      </div>
    </div>
  );

  return (
    <span ref={rootRef} style={{ position: "relative", display: "inline-flex" }} data-testid="global-notify-root">
      <button
        type="button"
        data-testid="notify-bell"
        aria-label={`通知${unread > 0 ? `（${unread} 条未读）` : ""}`}
        onClick={() => setOpen((v) => !v)}
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 34,
          height: 34,
          borderRadius: radius.md,
          border: `1px solid ${neutral[200]}`,
          backgroundColor: open ? "var(--color-primary-soft, rgba(37,99,235,0.08))" : "var(--color-surface)",
          color: neutral[600],
          cursor: "pointer",
        }}
      >
        {bellIcon}
        {unread > 0 && (
          <span
            data-testid="notify-badge"
            style={{
              position: "absolute",
              top: -6,
              right: -6,
              minWidth: 18,
              height: 18,
              padding: "0 5px",
              borderRadius: 9,
              backgroundColor: "#EF4444",
              color: "#fff",
              fontSize: 11,
              fontWeight: 600,
              lineHeight: "18px",
              textAlign: "center",
              boxSizing: "border-box",
            }}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && panel}
    </span>
  );
}
