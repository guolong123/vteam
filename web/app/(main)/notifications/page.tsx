"use client";

/**
 * 通知中心页（global-notify）：通知列表 + 通知设置两个页签。
 *
 * - 列表：类型/状态过滤、按日分组、单条已读跳转/删除、全部已读、清空已读；
 * - 设置：@提及/@所有人/群停止开关、免打扰时段、用户级渠道绑定管理
 *   （按事件订阅勾选、测试发送、解绑、绑定弹窗——渠道实体由「集成渠道」页维护）。
 */
import { useMemo, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  globalNotifyApi,
  type ChannelBinding,
  type NotificationItem,
} from "@/src/api/global-notify";
import {
  EmptyState,
  InlineNotice,
  PageWindow,
  PrimaryButton,
  SectionTitle,
  SegmentedTabs,
} from "@/src/components/ui";
import { neutral, space, radius, fontSize, fontFamily, shadow } from "@/src/theme/tokens";

/** 通知类型徽标文案。 */
const TYPE_LABEL: Record<string, string> = {
  mention: "@提及",
  group_all_stopped: "群停止",
};

function dayKey(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "今天";
  const yest = new Date(now.getTime() - 86_400_000);
  if (d.toDateString() === yest.toDateString()) return "昨天";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function timeText(iso: string): string {
  return new Date(iso).toTimeString().slice(0, 5);
}

/* ------------------------------ 小组件 ------------------------------ */

function Switch({
  checked,
  onChange,
  label,
  testid,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  testid: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testid}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: 40,
        height: 22,
        borderRadius: 11,
        backgroundColor: checked ? "#0D9488" : neutral[300],
        position: "relative",
        cursor: disabled ? "default" : "pointer",
        border: "none",
        padding: 0,
        flexShrink: 0,
        opacity: disabled ? 0.5 : 1,
        transition: "background-color .15s ease",
      }}
    >
      <span
        aria-hidden
        style={{
          position: "absolute",
          top: 2,
          left: checked ? 20 : 2,
          width: 18,
          height: 18,
          borderRadius: "50%",
          backgroundColor: "#fff",
          transition: "left .15s ease",
          boxShadow: "0 1px 3px rgba(0,0,0,.2)",
        }}
      />
    </button>
  );
}

const ghostBtn: CSSProperties = {
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[600],
  borderRadius: radius.md,
  padding: "6px 12px",
  fontSize: fontSize.sm,
  fontFamily: fontFamily.body,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const inputStyle: CSSProperties = {
  width: "100%",
  border: `1px solid ${neutral[200]}`,
  borderRadius: radius.md,
  padding: "8px 10px",
  fontSize: fontSize.sm,
  fontFamily: fontFamily.body,
  color: neutral[900],
  backgroundColor: "var(--color-surface)",
  boxSizing: "border-box",
};

/* ------------------------------ 列表页签 ------------------------------ */

function NotificationsTab() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "unread" | "read">("all");

  const listQuery = useQuery({
    queryKey: ["global-notify", "list", "all", typeFilter, statusFilter],
    queryFn: () =>
      globalNotifyApi.list({
        type: typeFilter === "all" ? undefined : typeFilter,
        status: statusFilter === "all" ? undefined : statusFilter,
        limit: 100,
      }),
  });

  const items = useMemo(() => listQuery.data?.items ?? [], [listQuery.data]);
  const unread = listQuery.data?.unread ?? 0;

  const grouped = useMemo(() => {
    const map = new Map<string, NotificationItem[]>();
    for (const n of items) {
      const key = dayKey(n.createdAt);
      const arr = map.get(key) ?? [];
      arr.push(n);
      map.set(key, arr);
    }
    return [...map.entries()];
  }, [items]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["global-notify"] });
  };

  const readMutation = useMutation({
    mutationFn: (id: string) => globalNotifyApi.markRead([id]),
    onSuccess: invalidate,
  });
  const markAllMutation = useMutation({
    mutationFn: () => globalNotifyApi.markRead(),
    onSuccess: invalidate,
  });
  const clearMutation = useMutation({
    mutationFn: () => globalNotifyApi.clearRead(),
    onSuccess: invalidate,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => globalNotifyApi.remove(id),
    onSuccess: invalidate,
  });

  const handleClick = (n: NotificationItem) => {
    if (!n.readAt) readMutation.mutate(n.id);
    // 会话页按 teamId 定位群聊（?c=group:<teamId>）
    if (n.teamId) {
      router.push(`/chat?c=group:${encodeURIComponent(n.teamId)}`);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.lg }}>
      {/* 过滤 + 批量操作 */}
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <SegmentedTabs
          testId="nc-type-filter"
          optionTestId="nc-type"
          items={[
            { key: "all", label: "全部" },
            { key: "mention", label: "@提及" },
            { key: "group_all_stopped", label: "群停止" },
          ]}
          active={typeFilter}
          onChange={setTypeFilter}
        />
        <SegmentedTabs
          testId="nc-status-filter"
          optionTestId="nc-status"
          items={[
            { key: "all", label: "全部" },
            { key: "unread", label: "未读", count: unread },
            { key: "read", label: "已读" },
          ]}
          active={statusFilter}
          onChange={(k) => setStatusFilter(k as "all" | "unread" | "read")}
        />
        <div style={{ flex: 1 }} />
        <button
          type="button"
          data-testid="nc-mark-all"
          onClick={() => markAllMutation.mutate()}
          disabled={unread === 0}
          style={{ ...ghostBtn, opacity: unread === 0 ? 0.45 : 1, cursor: unread === 0 ? "default" : "pointer" }}
        >
          全部已读
        </button>
        <button type="button" data-testid="nc-clear-read" onClick={() => clearMutation.mutate()} style={ghostBtn}>
          清空已读
        </button>
      </div>

      {listQuery.isError && (
        <InlineNotice kind="error">通知加载失败：{(listQuery.error as Error)?.message}</InlineNotice>
      )}

      {items.length === 0 && !listQuery.isLoading && (
        <EmptyState title="暂无通知" description="被 @ 提及或团队群内 Agent 全部停止时会在这里提醒你" />
      )}

      {grouped.map(([day, dayItems]) => (
        <section key={day}>
          <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[500], marginBottom: space.sm }}>{day}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
            {dayItems.map((n) => (
              <div
                key={n.id}
                data-testid="nc-item"
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: space.md,
                  padding: `${space.md}px ${space.lg}px`,
                  backgroundColor: "var(--color-surface)",
                  border: `1px solid ${neutral[200]}`,
                  borderRadius: radius.lg,
                  cursor: n.teamId && n.channelId ? "pointer" : "default",
                }}
                onClick={() => handleClick(n)}
              >
                <span
                  data-testid="nc-type-icon"
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: radius.md,
                    flexShrink: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: fontSize.md,
                    backgroundColor: n.type === "mention" ? "rgba(13,148,136,.1)" : "rgba(239,68,68,.08)",
                    color: n.type === "mention" ? "#0D9488" : "#EF4444",
                  }}
                >
                  {n.type === "mention" ? "@" : "⏻"}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                    {!n.readAt && (
                      <span data-testid="nc-unread-dot" aria-label="未读" style={{ width: 7, height: 7, borderRadius: "50%", backgroundColor: "#0D9488", flexShrink: 0 }} />
                    )}
                    <span style={{ fontSize: fontSize.sm, fontWeight: n.readAt ? 500 : 700, color: neutral[900] }}>{n.title}</span>
                    <span style={{ fontSize: fontSize.xs, color: neutral[400], backgroundColor: neutral[100], borderRadius: radius.sm, padding: "1px 6px", flexShrink: 0 }}>
                      {TYPE_LABEL[n.type] ?? n.type}
                    </span>
                    <span style={{ fontSize: fontSize.xs, color: neutral[400], marginLeft: "auto", flexShrink: 0 }}>{timeText(n.createdAt)}</span>
                  </div>
                  {n.body && (
                    <div style={{ marginTop: 4, fontSize: fontSize.sm, color: neutral[500], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {n.body}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="nc-item-delete"
                  aria-label="删除通知"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteMutation.mutate(n.id);
                  }}
                  style={{ ...ghostBtn, padding: "4px 8px", color: neutral[400] }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/* ------------------------------ 设置页签 ------------------------------ */

function SettingsTab() {
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ["global-notify", "settings"],
    queryFn: () => globalNotifyApi.getSettings(),
  });
  const bindingsQuery = useQuery({
    queryKey: ["global-notify", "bindings"],
    queryFn: () => globalNotifyApi.listBindings(),
  });

  const settings = settingsQuery.data;
  const [bindOpen, setBindOpen] = useState(false);

  const updateSettings = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      globalNotifyApi.updateSettings(patch as never),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["global-notify", "settings"] });
    },
  });

  const patch = (key: string, value: unknown) => {
    if (!settings) return;
    updateSettings.mutate({ [key]: value });
  };

  const unbindMutation = useMutation({
    mutationFn: (channelId: string) => globalNotifyApi.unbindChannel(channelId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["global-notify", "bindings"] });
    },
  });

  const toggleEventMutation = useMutation({
    mutationFn: ({ channelId, field, value }: { channelId: string; field: "mentionEnabled" | "groupStoppedEnabled"; value: boolean }) =>
      globalNotifyApi.bindChannel({
        notificationChannelId: channelId,
        [field]: value,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["global-notify", "bindings"] });
    },
  });

  const testMutation = useMutation({
    mutationFn: (channelId: string) => globalNotifyApi.testChannel(channelId),
  });

  const bindings: ChannelBinding[] = bindingsQuery.data ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.xl, maxWidth: 720 }}>
      {/* 提醒开关 */}
      <section>
        <SectionTitle testid="nc-section-remind">提醒设置</SectionTitle>
        <div style={{ display: "flex", flexDirection: "column", gap: space.md, backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg, padding: space.lg }}>
          {settings ? (
            <>
              <SettingRow label="有人 @我 时提醒" hint="群消息中被直接点名时生成通知" testid="setting-mention-me">
                <Switch checked={settings.mentionMe} onChange={(v) => patch("mentionMe", v)} label="有人 @我 时提醒" testid="setting-mention-me" />
              </SettingRow>
              <SettingRow label="@所有人 时提醒" hint="被 @all 广播时也通知我" testid="setting-mention-all">
                <Switch checked={settings.mentionAll} onChange={(v) => patch("mentionAll", v)} label="@所有人 时提醒" testid="setting-mention-all" />
              </SettingRow>
              <SettingRow label="群内 Agent 全部停止时提醒" hint="团队群全部 Agent 停止运行后通知一次" testid="setting-group-stopped">
                <Switch checked={settings.groupStopped} onChange={(v) => patch("groupStopped", v)} label="群内 Agent 全部停止时提醒" testid="setting-group-stopped" />
              </SettingRow>
              <SettingRow label="免打扰时段" hint="免打扰期间仅站内通知，不推送外部渠道" testid="setting-quiet">
                <Switch checked={settings.quietEnabled} onChange={(v) => patch("quietEnabled", v)} label="免打扰时段" testid="setting-quiet" />
              </SettingRow>
              {settings.quietEnabled && (
                <div style={{ display: "flex", alignItems: "center", gap: space.sm, paddingLeft: space.sm }}>
                  <input
                    data-testid="setting-quiet-from"
                    type="time"
                    value={settings.quietFrom}
                    onChange={(e) => patch("quietFrom", e.target.value)}
                    style={{ ...inputStyle, width: 130 }}
                  />
                  <span style={{ color: neutral[400] }}>至</span>
                  <input
                    data-testid="setting-quiet-to"
                    type="time"
                    value={settings.quietTo}
                    onChange={(e) => patch("quietTo", e.target.value)}
                    style={{ ...inputStyle, width: 130 }}
                  />
                </div>
              )}
            </>
          ) : (
            <InlineNotice kind="info">设置加载中…</InlineNotice>
          )}
        </div>
      </section>

      {/* 渠道绑定 */}
      <section>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: space.md }}>
          <SectionTitle subtitle="把通知额外推送到外部 IM / Webhook（渠道实体在「集成渠道」页维护）">通知渠道</SectionTitle>
          <PrimaryButton testid="nc-bind-open" onClick={() => setBindOpen(true)}>
            绑定渠道
          </PrimaryButton>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          {bindings.length === 0 && (
            <div style={{ padding: space.lg, textAlign: "center", color: neutral[400], fontSize: fontSize.sm, backgroundColor: "var(--color-surface)", border: `1px dashed ${neutral[200]}`, borderRadius: radius.lg }}>
              尚未绑定任何渠道
            </div>
          )}
          {bindings.map((ch) => (
            <div
              key={ch.notificationChannelId}
              data-testid="nc-channel-row"
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.md,
                padding: `${space.md}px ${space.lg}px`,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                borderRadius: radius.lg,
                flexWrap: "wrap",
              }}
            >
              <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                <div style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[900] }}>
                  {ch.name}
                  <span style={{ marginLeft: space.sm, fontSize: fontSize.xs, color: neutral[400] }}>
                    {ch.type === "wecom_group_robot" ? "企微群机器人" : "Webhook"}
                    {!ch.enabled && " · 已停用"}
                  </span>
                </div>
                {ch.lastStatus === "failed" && ch.lastError && (
                  <div data-testid="nc-channel-error" style={{ marginTop: 2, fontSize: fontSize.xs, color: "#EF4444" }}>
                    最近投递失败：{ch.lastError}
                  </div>
                )}
              </div>
              {/* 按事件订阅 */}
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.xs, color: neutral[600], cursor: "pointer" }}>
                <input
                  type="checkbox"
                  data-testid={`nc-channel-event-${ch.notificationChannelId}-mention`}
                  checked={ch.mentionEnabled}
                  onChange={(e) =>
                    toggleEventMutation.mutate({ channelId: ch.notificationChannelId, field: "mentionEnabled", value: e.target.checked })
                  }
                />
                @提及
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.xs, color: neutral[600], cursor: "pointer" }}>
                <input
                  type="checkbox"
                  data-testid={`nc-channel-event-${ch.notificationChannelId}-stopped`}
                  checked={ch.groupStoppedEnabled}
                  onChange={(e) =>
                    toggleEventMutation.mutate({ channelId: ch.notificationChannelId, field: "groupStoppedEnabled", value: e.target.checked })
                  }
                />
                群停止
              </label>
              <button
                type="button"
                data-testid={`nc-channel-test-${ch.notificationChannelId}`}
                onClick={() => testMutation.mutate(ch.notificationChannelId)}
                style={ghostBtn}
              >
                {testMutation.isPending && testMutation.variables === ch.notificationChannelId ? "发送中…" : "测试"}
              </button>
              <button
                type="button"
                data-testid={`nc-channel-unbind-${ch.notificationChannelId}`}
                onClick={() => unbindMutation.mutate(ch.notificationChannelId)}
                style={{ ...ghostBtn, color: "#EF4444" }}
              >
                解绑
              </button>
            </div>
          ))}
          {testMutation.data?.ok && (
            <InlineNotice kind="success">测试消息已发送，请到渠道对应群/地址确认收到。</InlineNotice>
          )}
          {testMutation.isError && (
            <InlineNotice kind="error">测试发送失败：{(testMutation.error as Error)?.message}</InlineNotice>
          )}
        </div>
      </section>

      {bindOpen && (
        <BindChannelModal
          onClose={() => setBindOpen(false)}
          onBound={() => {
            setBindOpen(false);
            void queryClient.invalidateQueries({ queryKey: ["global-notify", "bindings"] });
          }}
        />
      )}
    </div>
  );
}

function SettingRow({
  label,
  hint,
  testid,
  children,
}: {
  label: string;
  hint: string;
  testid: string;
  children: React.ReactNode;
}) {
  return (
    <div data-testid={testid} style={{ display: "flex", alignItems: "center", gap: space.md }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: fontSize.sm, fontWeight: 500, color: neutral[900] }}>{label}</div>
        <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2 }}>{hint}</div>
      </div>
      {children}
    </div>
  );
}

/* ------------------------------ 绑定弹窗 ------------------------------ */

function BindChannelModal({ onClose, onBound }: { onClose: () => void; onBound: () => void }) {
  const channelsQuery = useQuery({
    queryKey: ["global-notify", "channels"],
    queryFn: () => globalNotifyApi.listChannels(),
  });
  const channels = channelsQuery.data ?? [];
  const [selectedId, setSelectedId] = useState<string>("");
  const [mention, setMention] = useState(true);
  const [stopped, setStopped] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const bindMutation = useMutation({
    mutationFn: () =>
      globalNotifyApi.bindChannel({
        notificationChannelId: selectedId,
        mentionEnabled: mention,
        groupStoppedEnabled: stopped,
      }),
    onSuccess: onBound,
    onError: (err: Error) => setError(err.message),
  });

  const modalCard: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: 1100,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(15,23,42,.4)",
  };

  return (
    <div data-testid="nc-bind-modal" style={modalCard} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ width: "min(480px, calc(100vw - 32px))", backgroundColor: "var(--color-surface)", borderRadius: radius.lg, boxShadow: shadow.lg, padding: space.xl, display: "flex", flexDirection: "column", gap: space.lg }}>
        <div style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>绑定通知渠道</div>

        {channelsQuery.isError && <InlineNotice kind="error">渠道列表加载失败</InlineNotice>}

        <div>
          <div style={{ fontSize: fontSize.sm, fontWeight: 500, color: neutral[700], marginBottom: space.sm }}>选择渠道</div>
          {channels.length === 0 ? (
            <InlineNotice kind="info">暂无可用渠道，请先到「集成渠道」页创建。</InlineNotice>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
              {channels.map((ch) => (
                <label
                  key={ch.id}
                  data-testid={`nc-bind-type-${ch.id}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: space.md,
                    padding: `${space.sm}px ${space.md}px`,
                    border: `1px solid ${selectedId === ch.id ? "#0D9488" : neutral[200]}`,
                    borderRadius: radius.md,
                    cursor: ch.enabled ? "pointer" : "default",
                    opacity: ch.enabled ? 1 : 0.5,
                    backgroundColor: selectedId === ch.id ? "rgba(13,148,136,.06)" : "transparent",
                  }}
                >
                  <input
                    type="radio"
                    name="nc-bind-channel"
                    checked={selectedId === ch.id}
                    disabled={!ch.enabled}
                    onChange={() => setSelectedId(ch.id)}
                  />
                  <span style={{ fontSize: fontSize.sm, color: neutral[900] }}>{ch.name}</span>
                  <span style={{ fontSize: fontSize.xs, color: neutral[400] }}>
                    {ch.type === "wecom_group_robot" ? "企微群机器人" : "Webhook"}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>

        <div>
          <div style={{ fontSize: fontSize.sm, fontWeight: 500, color: neutral[700], marginBottom: space.sm }}>订阅事件</div>
          <div style={{ display: "flex", gap: space.lg }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.sm, color: neutral[600], cursor: "pointer" }}>
              <input type="checkbox" data-testid="nc-bind-event-mention" checked={mention} onChange={(e) => setMention(e.target.checked)} />
              @提及
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: fontSize.sm, color: neutral[600], cursor: "pointer" }}>
              <input type="checkbox" data-testid="nc-bind-event-stopped" checked={stopped} onChange={(e) => setStopped(e.target.checked)} />
              群停止
            </label>
          </div>
        </div>

        {error && <InlineNotice kind="error">{error}</InlineNotice>}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: space.sm }}>
          <button type="button" onClick={onClose} style={ghostBtn}>
            取消
          </button>
          <PrimaryButton
            testid="nc-bind-confirm"
            disabled={!selectedId || bindMutation.isPending}
            onClick={() => bindMutation.mutate()}
          >
            {bindMutation.isPending ? "绑定中…" : "绑定"}
          </PrimaryButton>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export default function NotificationsPage() {
  const [tab, setTab] = useState("list");
  return (
    <PageWindow testId="notification-center-root">
      <SegmentedTabs
        testId="nc-tabs"
        optionTestId="nc-tab"
        items={[
          { key: "list", label: "通知列表" },
          { key: "settings", label: "通知设置" },
        ]}
        active={tab}
        onChange={setTab}
      />
      {tab === "list" ? <NotificationsTab /> : <SettingsTab />}
    </PageWindow>
  );
}
