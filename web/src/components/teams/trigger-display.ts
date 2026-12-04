/**
 * 触发器展示口径（会话页「触发」Tab + 详情弹窗共用）
 * =============================================
 * 服务端 display 字段为唯一真相；老服务端缺席时按 kind 推断，保证不崩。
 * 目标：所有主视图只出现「人话机制 / 时间 / 创建者 / 接收者 / 群聊名称」，
 * raw id 仅在明确标注的技术信息里出现。
 */

export type TriggerMechanism = "once" | "repeat" | "condition" | "system";

export interface TriggerDisplayFields {
  scopeLabel?: string | null;
  scopeTeam?: string | null;
  ownerLabel?: string | null;
  taskLabel?: string | null;
  description?: string | null;
  mechanism?: TriggerMechanism;
  mechanismLabel?: string;
  scheduleText?: string;
  creatorLabel?: string;
  recipientLabel?: string;
  recipientChannel?: string | null;
  repeatText?: string | null;
}

/** helper 只需的最小行形状（TriggerItem 可赋值）。 */
export interface TriggerLike {
  kind: string;
  status: string;
  dueAt: string | null;
  nextFireAt: string | null;
  ownerInstanceId?: string | null;
  display?: TriggerDisplayFields | null;
}

const MECHANISM_LABEL: Record<TriggerMechanism, string> = {
  once: "一次性定时",
  repeat: "周期定时",
  condition: "条件触发",
  system: "系统自动",
};

const KIND_LABEL: Record<string, string> = {
  receipt_nudge: "催办",
  review_round_timeout: "评审超时",
  progression_patrol: "进度巡检",
  session_idle_scan: "空闲扫描",
  hook_fire: "定时",
  hook_poll: "条件",
  memory_maintenance: "记忆整理",
};

export function triggerMechanism(t: TriggerLike): TriggerMechanism {
  const m = t.display?.mechanism;
  if (m === "once" || m === "repeat" || m === "condition" || m === "system") {
    return m;
  }
  if (t.kind === "hook_fire") return "once";
  if (t.kind === "hook_poll" || t.kind === "session_idle_scan") {
    return "condition";
  }
  return "system";
}

export function triggerMechanismLabel(t: TriggerLike): string {
  return t.display?.mechanismLabel ?? MECHANISM_LABEL[triggerMechanism(t)];
}

export function triggerKindLabel(t: TriggerLike): string {
  return KIND_LABEL[t.kind] ?? t.kind;
}

/** 触发后消息发给谁（服务端解析的席位名）。 */
export function triggerRecipient(t: TriggerLike): string {
  return (
    t.display?.recipientLabel ??
    t.display?.ownerLabel ??
    t.ownerInstanceId ??
    "—"
  );
}

/** 谁设置的（注册 hook 的 Agent / 系统）。 */
export function triggerCreator(t: TriggerLike): string {
  return t.display?.creatorLabel ?? t.display?.ownerLabel ?? "系统";
}

/** 范围人话（团队维度 scopeTeam 与 scopeLabel 同名，避免「A · A」）。 */
export function triggerScope(t: TriggerLike): string {
  const d = t.display;
  if (d?.scopeTeam && d.scopeLabel && d.scopeTeam !== d.scopeLabel) {
    return `${d.scopeTeam} · ${d.scopeLabel}`;
  }
  return d?.scopeLabel || d?.scopeTeam || "全局";
}

/** 触发时间的人话描述（周期任务为「每天 09:00（北京时间）」等）。 */
export function triggerScheduleText(t: TriggerLike): string | null {
  return t.display?.scheduleText ?? null;
}
