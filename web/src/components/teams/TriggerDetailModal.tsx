"use client";

/**
 * TriggerDetailModal：会话页「触发」Tab 的行详情弹窗。
 *
 * 纯展示组件（数据全部来自列表行，打开零请求）。按
 * 「怎么触发的 → 谁设置的 / 发给谁 → 范围 / 任务 → 执行情况」四组叙述，
 * 所有主信息都是服务端解析后的名称与人话时间；raw id 收进底部可折叠的
 * 「技术信息」，正常阅读时不再出现 tmr_ / tmm_ / hks_ 等内部标识。
 *
 * 取消入口：仅 Agent 来源渲染（系统触发器只读，服务端有二次强制 403 TRIGGER_SYSTEM_READONLY）。
 */
import { DocModalShell } from "@/src/components/teams/DocModalShell";
import type { TriggerItem } from "@/src/components/teams/TeamRightPanel";
import {
  triggerCreator,
  triggerKindLabel,
  triggerMechanismLabel,
  triggerRecipient,
  triggerScope,
  triggerScheduleText,
} from "@/src/components/teams/trigger-display";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const TRIGGER_STATUS_LABEL: Record<string, string> = {
  pending: "待触发",
  firing: "触发中",
  fired: "已触发",
  cancelled: "已取消",
  failed: "失败",
};

/** 绝对时间短标签（无效/缺失返回「—」）。 */
function at(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? new Date(t).toLocaleString("zh-CN") : "—";
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.xs,
        marginTop: space.sm,
      }}
    >
      <div
        style={{
          fontSize: fontSize.sm,
          fontWeight: 600,
          color: neutral[800],
          paddingBottom: space.xs,
          borderBottom: `1px solid ${neutral[200]}`,
        }}
      >
        {title}
      </div>
      {children}
    </div>
  );
}

function DetailRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        gap: space.sm,
        padding: `${space.xs}px 0`,
        borderBottom: `1px solid ${neutral[100]}`,
        fontSize: fontSize.sm,
      }}
    >
      <span style={{ flexShrink: 0, width: 72, color: neutral[400] }}>
        {label}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          color: neutral[700],
          wordBreak: "break-word",
          fontFamily: mono ? fontFamily.mono : undefined,
        }}
      >
        {value}
      </span>
    </div>
  );
}

export function TriggerDetailModal({
  trigger,
  onCancel,
  onClose,
}: {
  /** 当前展示的触发器（null=关闭）。 */
  trigger: TriggerItem | null;
  /** 取消该触发器（缺省或系统来源则不渲染取消入口）。 */
  onCancel?: (t: TriggerItem) => void;
  onClose: () => void;
}) {
  if (!trigger) return null;
  const t = trigger;
  const schedule = triggerScheduleText(t);
  const status = TRIGGER_STATUS_LABEL[t.status] ?? t.status;
  const title =
    t.display?.description?.trim() ||
    [
      triggerMechanismLabel(t),
      schedule ?? at(t.nextFireAt ?? t.dueAt),
      triggerRecipient(t),
    ]
      .filter(Boolean)
      .join(" · ") ||
    triggerKindLabel(t);

  return (
    <DocModalShell
      testid="trigger-detail-modal"
      title={title}
      subtitle={status}
      subtitleTestid="trigger-detail-status"
      closeTestid="trigger-detail-close"
      onClose={onClose}
    >
      <div data-testid="trigger-detail-body">
        <Section title="怎么触发的">
          <DetailRow
            label="触发方式"
            value={`${triggerMechanismLabel(t)} · ${triggerKindLabel(t)}`}
          />
          <DetailRow
            label="触发时间"
            value={schedule ?? at(t.nextFireAt ?? t.dueAt)}
          />
          <DetailRow
            label="重复规则"
            value={t.display?.repeatText ?? "仅触发一次"}
          />
        </Section>

        <Section title="谁设置的 / 发给谁">
          <DetailRow label="创建者" value={triggerCreator(t)} />
          <DetailRow label="目标席位" value={triggerRecipient(t)} />
          {t.display?.recipientChannel && (
            <DetailRow label="投递群聊" value={t.display.recipientChannel} />
          )}
          <DetailRow
            label="来源"
            value={t.source === "agent" ? "Agent" : "系统"}
          />
        </Section>

        <Section title="范围 / 任务">
          <DetailRow label="范围" value={triggerScope(t)} />
          {t.display?.taskLabel && (
            <DetailRow label="任务" value={t.display.taskLabel} />
          )}
        </Section>

        <Section title="执行情况">
          <DetailRow label="当前状态" value={status} />
          <DetailRow label="已触发" value={`${t.fireCount} 次`} />
          <DetailRow label="尝试次数" value={String(t.attempts)} />
          <DetailRow label="应触发" value={at(t.dueAt)} />
          <DetailRow
            label="下次触发"
            value={t.nextFireAt ? at(t.nextFireAt) : "—（一次性或已终态）"}
          />
          <DetailRow label="创建时间" value={at(t.createdAt)} />
          {(t.skipReason || t.status === "cancelled") && (
            <DetailRow
              label={t.status === "cancelled" ? "取消原因" : "跳过原因"}
              value={
                <span style={{ color: "var(--color-warn-text)" }}>
                  {t.skipReason ?? "未记录（历史数据，当时未写入取消原因）"}
                </span>
              }
            />
          )}
          {t.lastError && (
            <DetailRow
              label="最后错误"
              value={
                <span style={{ color: "var(--color-danger-text)" }}>
                  {t.lastError}
                </span>
              }
            />
          )}
        </Section>

        {/* 排障用：默认折叠，正常阅读不被内部 id 干扰 */}
        <details
          data-testid="trigger-detail-raw"
          style={{ marginTop: space.md, fontSize: fontSize.sm }}
        >
          <summary
            style={{
              cursor: "pointer",
              color: neutral[400],
              fontFamily: fontFamily.body,
            }}
          >
            技术信息（ID / 内部类型）
          </summary>
          <div style={{ paddingTop: space.sm }}>
            <DetailRow label="触发器 ID" value={t.id} mono />
            <DetailRow label="内部类型" value={t.kind} mono />
          </div>
        </details>
      </div>
      {onCancel && t.source === "agent" && (
        <div style={{ display: "flex", marginTop: space.md }}>
          <button
            type="button"
            data-testid="trigger-detail-cancel"
            onClick={() => onCancel(t)}
            style={{
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              border: "1px solid rgba(239,68,68,0.22)",
              backgroundColor: "rgba(239,68,68,0.06)",
              color: "var(--color-danger-text)",
              fontSize: fontSize.sm,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            取消该触发器
          </button>
        </div>
      )}
    </DocModalShell>
  );
}
