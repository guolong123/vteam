/**
 * QuestionModal：模型提问 / 工具权限确认 / 敏感输入弹窗（worker 检测 serve pending → ingress 落库 → SSE → 本组件）。
 * =============================================
 * - kind=question：header + question + 选项列表（单选/多选按 multiple）+ 自定义输入（custom）+「拒绝」；
 * - kind=permission：title + pattern + 三个按钮「允许一次(once) / 总是允许(always) / 拒绝(reject)」；
 * - kind=secret_input：只读命令模板 + reason（可缺省）+ 每个声明变量一个输入框
 *   （`secret:true` → type=password + autoComplete=new-password；非敏感 → text）+ 必填门控
 *   +「取消 / 确认」；确认发 `{secrets:{变量:值}}`，取消与关闭/Esc/遮罩一律发 `{secrets:null}`
 *   （server 固定按取消处理 → cancelled，不执行命令），全部经 lib/secret-question 组装；
 * - secret 值只存在本组件的私有 state（不复用 customInput 共享态），关闭即清空，
 *   不进 URL / SSE / console / DOM（关闭后组件卸载，state 一并回收）；
 * - 确认调 reply API（POST /questions/:id/reply），成功关闭；拒绝调 replies=null / response=reject；
 * - 风格对齐 ConfirmDialog（token 引用 @/src/theme/tokens，absolute 相对宿主，无 fixed/100vh）；
 * - 弹窗不阻塞消息列表（仅视觉层覆盖，消息流 delta 照常滚动渲染）。
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import { useFocusTrap } from "@/hooks/use-focus-trap";
import {
  buildSecretReply,
  canSubmitSecret,
  secretReasonOf,
  secretTemplateOf,
  secretVariablesOf,
  type SecretVariableField,
} from "@/lib/secret-question";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** serve question 选项/单条（对齐 use-realtime RealtimeQuestionInfo）。 */
export interface QuestionModalOption {
  label: string;
  description: string;
}
export interface QuestionModalItem {
  question: string;
  header: string;
  options: QuestionModalOption[];
  multiple?: boolean;
  custom?: boolean;
}

/** secret_input content.variables 元数据条目（server 只落 name/secret）。 */
export interface QuestionModalSecretVariable {
  name: string;
  secret?: boolean;
}

/**
 * secret_input content（对齐 server createSecretForPlatform 落库形状）：
 * 只含模板与变量元数据，**不含也不会含任何 secret 值**。
 */
export interface QuestionModalSecretContent {
  source?: string;
  template?: string;
  variables?: QuestionModalSecretVariable[];
  reason?: string | null;
}

/** AgentQuestion DTO（对齐 GET /questions 响应项 / agent.question 事件 payload.question）。 */
export interface QuestionModalData {
  id: string;
  requestId: string;
  kind: "question" | "permission" | "secret_input";
  content:
    | { questions: QuestionModalItem[]; source?: string }
    | { title?: string; pattern?: string | string[] | null; type?: string }
    | QuestionModalSecretContent;
  status: string;
  taskId: string | null;
  agentId: string | null;
  /** 托管模式标记：任务开启托管时请求改由主 Agent 确认，页面不弹窗。 */
  managedMode?: boolean;
}

/**
 * 弹窗提交体（POST /questions/:id/reply 请求体，三类 kind 共用一个类型）：
 * - question：answers label 数组 / null=拒绝；
 * - permission：response；
 * - secret_input：secrets {变量名: 值} / null=取消。
 */
export interface QuestionModalSubmitPayload {
  answers?: string[][] | null;
  response?: "once" | "always" | "reject";
  secrets?: Record<string, string> | null;
}

export interface QuestionModalProps {
  open: boolean;
  /** 当前待处理的 AgentQuestion（null 关闭）。 */
  question: QuestionModalData | null;
  submitting?: boolean;
  onClose: () => void;
  /** 提交回复（question: answers label 数组/null=拒绝；permission: response；secret_input: secrets/null）。 */
  onSubmit: (payload: QuestionModalSubmitPayload) => void;
}

/** 权限确认按钮（once/always/reject）。 */
const PERMISSION_ACTIONS: Array<{ value: "once" | "always" | "reject"; label: string }> = [
  { value: "once", label: "允许一次" },
  { value: "always", label: "总是允许" },
  { value: "reject", label: "拒绝" },
];

export function QuestionModal({
  open,
  question,
  submitting = false,
  onClose,
  onSubmit,
}: QuestionModalProps) {
  // question 多选/自定义输入的选择态（重开时重置）
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [customInput, setCustomInput] = useState("");
  // secret_input 填写值：独立于 customInput 的私有态，关闭即清空（值不留在组件状态）
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});

  const isSecret = question?.kind === "secret_input";
  const questionId = question?.id ?? null;

  /** 关闭入口（Esc / 遮罩 / 焦点陷阱）：secret 一律以 `{secrets:null}` 取消，其余沿用 onClose。 */
  const requestClose = useCallback(() => {
    if (isSecret) {
      if (submitting) return;
      onSubmit(buildSecretReply("cancel", [], {}));
      return;
    }
    onClose();
  }, [submitting, isSecret, onClose, onSubmit]);

  // 打开或**切换到另一条 question** 都要重置：队列直切时 open 不翻转，
  // 否则上一条已填的 secret 会残留在下一条的输入框里（并可能被提交）。
  useEffect(() => {
    setSelected(new Set());
    setCustomInput("");
    setSecretValues({});
  }, [open, questionId]);

  // Esc 关闭（对齐 ConfirmDialog / reject-modal 模式）
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, requestClose]);

  const dialogRef = useFocusTrap<HTMLDivElement>(open, requestClose);

  if (!open || !question) return null;

  const isPermission = question.kind === "permission";
  const permissionContent =
    !isPermission || typeof question.content === "object" && "questions" in question.content
      ? null
      : (question.content as { title?: string; pattern?: string | string[] | null; type?: string });
  const questions =
    isPermission || !("questions" in (question.content ?? {}))
      ? []
      : ((question.content as { questions: QuestionModalItem[] }).questions ?? []);
  const secretTemplate = isSecret ? secretTemplateOf(question.content) : "";
  const secretReason = isSecret ? secretReasonOf(question.content) : null;
  const secretFields: SecretVariableField[] = isSecret ? secretVariablesOf(question.content) : [];
  // 平台确认请求（source=platform）：单问题、单选、无自定义输入、选项无描述时，
  // 直接以底部操作按钮承载选项（避免「选项卡片 + 底部确认/拒绝」两排按钮重复）。
  const contentSource =
    !isPermission && !isSecret && question.content && typeof question.content === "object" && "source" in question.content
      ? (question.content as { source?: string }).source
      : undefined;
  const simpleConfirmQuestion =
    contentSource === "platform" &&
    questions.length === 1 &&
    !questions[0].multiple &&
    !questions[0].custom &&
    questions[0].options.length > 0 &&
    questions[0].options.every((opt) => !opt.description)
      ? questions[0]
      : null;

  const toggleOption = (index: number, multiple?: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (multiple) {
        next.has(index) ? next.delete(index) : next.add(index);
      } else {
        next.clear();
        next.add(index);
      }
      return next;
    });
  };

  const buildAnswers = (): string[][] =>
    questions.map((q, i) => {
      const labels = [...selected].map((idx) => questions[idx]?.options[idx]?.label ?? "").filter(Boolean);
      const custom = q.custom && customInput.trim() ? [customInput.trim()] : [];
      // 单选：只保留当前 question 的选中项
      const own = q.multiple ? labels : i === [...selected][0] && [...selected].length > 0 && !q.multiple ? labels : [];
      return [...own, ...custom];
    });

  const canSubmit = isPermission || questions.every((q) => {
    if (q.custom && customInput.trim()) return true;
    if (!q.options.length) return false;
    return [...selected].length > 0;
  });
  const secretCanSubmit = canSubmitSecret(secretFields, secretValues);

  return (
    <div
      data-testid="question-modal"
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 60,
        display: "flex",
        /*
         * 小屏（2026-11-18）：原来只有 paddingTop 10% 且卡片不限高 →
         * 敏感输入弹窗内容一长就把「确认」按钮顶到宿主容器外，点不到也滚不动。
         * 改为「整层可滚动 + 卡片自身限高」：
         * - 外层 overflowY:auto，卡片比视口高时整层可滚（遮罩仍固定铺满，点击关闭不受影响）；
         * - alignItems:flex-start + 纵向 padding，滚动到顶/底都留呼吸位；
         * - 卡片 maxHeight + 内部 flex 分区（头部固定 / 主体滚动 / 按钮固定），
         *   保证「确认 / 取消」在任何高度下都常驻可见。
         */
        alignItems: "flex-start",
        justifyContent: "center",
        padding: "24px 0",
        overflowY: "auto",
        overscrollBehavior: "contain",
        ...baseFont,
      }}
    >
      <style>{`
.question-option-btn { transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease; }
.question-option-btn:hover { border-color: color-mix(in srgb, var(--color-primary) 45%, var(--color-neutral-300)); background-color: color-mix(in srgb, var(--color-primary) 4%, var(--color-surface)); }
.question-option-btn:focus-visible { box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 20%, transparent); }
.question-custom-input:focus { border-color: var(--color-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 14%, transparent); outline: none; }
.question-confirm-action { outline: none; }
.question-confirm-action:focus-visible { box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 20%, transparent); }
`}</style>
      {/* 遮罩：点击关闭（不阻塞底层消息流，仅视觉覆盖） */}
      <div
        aria-hidden
        data-testid="question-modal-mask"
        onClick={(e) => {
          e.stopPropagation();
          requestClose();
        }}
        style={{ position: "absolute", inset: 0, backgroundColor: "rgba(15,23,42,.32)" }}
      />
      {/* 弹窗卡片 */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={isPermission ? "权限确认" : isSecret ? "敏感信息填写" : "Agent 提问"}
        style={{
          position: "relative",
          width: 440,
          maxWidth: "calc(100% - 32px)",
          /*
           * 限高而非固定高度：内容短时卡片自然收缩；内容长时卡片最多占满可视高度，
           * 主体区（下方 question-modal-body）内部滚动，操作按钮行始终留在底部。
           * 减去 48px 给整层 padding 与遮罩留边，避免卡片贴边。
           */
          maxHeight: "calc(100% - 48px)",
          display: "flex",
          flexDirection: "column",
          gap: space.md,
          padding: `${space.xl}px`,
          borderRadius: radius.lg,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
          overflow: "hidden",
        }}
      >
        <div style={{ flexShrink: 0 }}>
          <div style={{ fontSize: fontSize.xl, fontWeight: 600, color: neutral[900], lineHeight: 1.3 }}>
            {isPermission ? "工具权限确认" : isSecret ? "填写敏感信息" : "Agent 需要您的确认"}
          </div>
          {isPermission && permissionContent && (
            <div style={{ marginTop: space.sm, display: "flex", flexDirection: "column", gap: space.xs }}>
              <div style={{ fontSize: fontSize.md, color: neutral[700], fontWeight: 500 }}>
                {permissionContent.title ?? permissionContent.type ?? "权限请求"}
              </div>
              {permissionContent.pattern && (
                <code
                  style={{
                    fontSize: fontSize.sm,
                    color: neutral[600],
                    backgroundColor: neutral[50],
                    borderRadius: radius.sm,
                    padding: `${2}px ${space.sm}px`,
                    alignSelf: "flex-start",
                    fontFamily: fontFamily.mono,
                  }}
                >
                  {Array.isArray(permissionContent.pattern)
                    ? permissionContent.pattern.join(", ")
                    : permissionContent.pattern}
                </code>
              )}
            </div>
          )}
        </div>

        {/*
          主体区：唯一可滚动区域（flex:1 + minHeight:0）。
          头部标题与底部按钮行不参与滚动，所以小屏/矮窗口下「确认」始终可点。
          overscrollBehavior:contain 防止滚到底后把滚动传给外层页面。
        */}
        <div
          data-testid="question-modal-body"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overscrollBehavior: "contain",
            display: "flex",
            flexDirection: "column",
            gap: space.md,
            // 卡片有 padding，滚动条贴内容右缘更自然
            marginRight: space.xs,
            paddingRight: space.xs,
          }}
        >
        {!isPermission && !isSecret && (
          <div style={{ display: "flex", flexDirection: "column", gap: space.lg }}>
            {questions.length === 0 && (
              <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>（无详细问题内容）</div>
            )}
            {questions.map((q, qIdx) => {
              const isSimpleConfirm = simpleConfirmQuestion === q;
              return (
                <div key={qIdx} style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
                  {q.header ? (
                    <span
                      style={{
                        alignSelf: "flex-start",
                        display: "inline-flex",
                        alignItems: "center",
                        fontSize: fontSize.xs,
                        fontWeight: 600,
                        color: neutral[600],
                        backgroundColor: neutral[100],
                        border: `1px solid ${neutral[200]}`,
                        borderRadius: radius.pill,
                        padding: "2px 10px",
                        lineHeight: 1.5,
                      }}
                    >
                      {q.header}
                    </span>
                  ) : null}
                  <div
                    style={{
                      fontSize: fontSize.lg,
                      fontWeight: 600,
                      color: neutral[900],
                      lineHeight: 1.6,
                    }}
                  >
                    {q.question}
                  </div>
                  {!isSimpleConfirm && q.options.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
                      {q.options.map((opt, optIdx) => {
                        const globalIdx = qIdx * 100 + optIdx;
                        const isSelected = selected.has(globalIdx);
                        return (
                          <button
                            key={optIdx}
                            type="button"
                            className="question-option-btn"
                            data-testid={`question-option-${qIdx}-${optIdx}`}
                            onClick={() => toggleOption(globalIdx, q.multiple)}
                            style={{
                              textAlign: "left",
                              padding: `${space.sm + 2}px ${space.md}px`,
                              borderRadius: radius.md,
                              border: `1.5px solid ${isSelected ? "var(--color-primary)" : neutral[200]}`,
                              backgroundColor: isSelected
                                ? "color-mix(in srgb, var(--color-primary) 8%, var(--color-surface))"
                                : "var(--color-surface)",
                              color: neutral[800],
                              fontSize: fontSize.md,
                              cursor: "pointer",
                              display: "flex",
                              alignItems: "flex-start",
                              gap: space.sm,
                              fontFamily: fontFamily.body,
                              outline: "none",
                              boxShadow: isSelected
                                ? "0 0 0 3px color-mix(in srgb, var(--color-primary) 12%, transparent)"
                                : "none",
                            }}
                          >
                            <span
                              aria-hidden
                              style={{
                                marginTop: 2,
                                width: 16,
                                height: 16,
                                borderRadius: q.multiple ? 4 : "50%",
                                border: `1.5px solid ${isSelected ? "var(--color-primary)" : neutral[300]}`,
                                backgroundColor:
                                  q.multiple && isSelected ? "var(--color-primary)" : "var(--color-surface)",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                flexShrink: 0,
                                boxSizing: "border-box",
                              }}
                            >
                              {q.multiple ? (
                                isSelected ? (
                                  <span style={{ color: "#FFFFFF", fontSize: 11, lineHeight: 1 }}>✓</span>
                                ) : null
                              ) : isSelected ? (
                                <span
                                  style={{
                                    width: 8,
                                    height: 8,
                                    borderRadius: "50%",
                                    backgroundColor: "var(--color-primary)",
                                  }}
                                />
                              ) : null}
                            </span>
                            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                              <span style={{ fontWeight: 500, lineHeight: 1.5 }}>{opt.label}</span>
                              {opt.description && (
                                <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.5 }}>
                                  {opt.description}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {q.custom && (
                    <input
                      data-testid={`question-custom-${qIdx}`}
                      className="question-custom-input"
                      value={customInput}
                      onChange={(e) => setCustomInput(e.target.value)}
                      placeholder="输入自定义答案…"
                      style={{
                        padding: `${space.sm + 1}px ${space.md}px`,
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        fontSize: fontSize.md,
                        fontFamily: fontFamily.body,
                        color: neutral[900],
                        backgroundColor: "var(--color-surface)",
                        outline: "none",
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}

        {isSecret && (
          <div data-testid="question-secret-body" style={{ display: "flex", flexDirection: "column", gap: space.md }}>
            <div style={{ fontSize: fontSize.sm, color: neutral[600], lineHeight: 1.5 }}>
              模型请求执行一条需要敏感输入的命令。填入的值只随本次回复提交，不写入会话与页面。
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: space.xs }}>
              <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>命令模板（只读）</div>
              <textarea
                data-testid="question-secret-template"
                aria-label="命令模板"
                readOnly
                tabIndex={-1}
                rows={Math.min(6, Math.max(2, secretTemplate.split("\n").length))}
                value={secretTemplate}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  resize: "vertical",
                  padding: `${space.sm + 1}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: neutral[50],
                  color: neutral[700],
                  fontSize: fontSize.sm,
                  fontFamily: fontFamily.mono,
                  lineHeight: 1.5,
                }}
              />
            </div>
            {secretReason && (
              <div data-testid="question-secret-reason" style={{ fontSize: fontSize.sm, color: neutral[600] }}>
                申请原因：{secretReason}
              </div>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
              {secretFields.length === 0 && (
                <div data-testid="question-secret-no-vars" style={{ fontSize: fontSize.sm, color: neutral[500] }}>
                  （未声明变量：确认即可执行）
                </div>
              )}
              {secretFields.map((field, idx) => (
                <label
                  key={field.name}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.xs,
                    fontSize: fontSize.sm,
                    color: neutral[700],
                  }}
                >
                  <span>
                    {field.name}
                    {field.secret ? <span style={{ color: neutral[500] }}>（敏感）</span> : null}
                  </span>
                  <input
                    data-testid={`question-secret-input-${idx}`}
                    type={field.secret ? "password" : "text"}
                    autoComplete={field.secret ? "new-password" : "off"}
                    autoFocus={idx === 0}
                    value={secretValues[field.name] ?? ""}
                    onChange={(e) => setSecretValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                    style={{
                      padding: `${space.sm + 1}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      fontSize: fontSize.md,
                      fontFamily: fontFamily.body,
                    }}
                  />
                </label>
              ))}
            </div>
          </div>
        )}

        </div>

        {/* 操作区：不滚动、常驻卡片底部（小屏「点不到确认」的根因修复） */}
        <div
          data-testid="question-modal-actions"
          style={{
            display: "flex",
            justifyContent: "flex-end",
            flexWrap: "wrap",
            gap: space.sm,
            flexShrink: 0,
            paddingTop: space.md,
            borderTop: `1px solid ${neutral[200]}`,
          }}
        >
          {isSecret ? (
            <>
              <button
                type="button"
                data-testid="question-secret-cancel"
                onClick={() => onSubmit(buildSecretReply("cancel", secretFields, secretValues))}
                disabled={submitting}
                style={{
                  padding: `${space.sm + 1}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.md,
                  cursor: submitting ? "default" : "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                {submitting ? "处理中…" : "取消"}
              </button>
              <button
                type="button"
                data-testid="question-secret-submit"
                onClick={() => onSubmit(buildSecretReply("submit", secretFields, secretValues))}
                disabled={submitting || !secretCanSubmit}
                style={{
                  padding: `${space.sm + 1}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.md,
                  fontWeight: 500,
                  cursor: submitting || !secretCanSubmit ? "default" : "pointer",
                  opacity: submitting || !secretCanSubmit ? 0.6 : 1,
                  fontFamily: fontFamily.body,
                }}
              >
                {submitting ? "处理中…" : "确认"}
              </button>
            </>
          ) : isPermission ? (
            <>
              <button
                type="button"
                data-testid="question-modal-close"
                onClick={onClose}
                disabled={submitting}
                style={{
                  padding: `${space.sm + 1}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  fontSize: fontSize.md,
                  cursor: submitting ? "default" : "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                稍后决定
              </button>
              {PERMISSION_ACTIONS.map((action) => (
                <button
                  key={action.value}
                  type="button"
                  data-testid={`question-permission-${action.value}`}
                  onClick={() => onSubmit({ response: action.value })}
                  disabled={submitting}
                  style={{
                    padding: `${space.sm + 1}px ${space.lg}px`,
                    borderRadius: radius.pill,
                    border: "none",
                    backgroundColor:
                      action.value === "reject" ? "var(--color-danger-text)" : action.value === "always" ? "var(--color-success-text)" : "var(--color-primary)",
                    color: "#FFFFFF",
                    fontSize: fontSize.md,
                    fontWeight: 500,
                    cursor: submitting ? "default" : "pointer",
                    opacity: submitting ? 0.6 : 1,
                    fontFamily: fontFamily.body,
                  }}
                >
                  {submitting ? "处理中…" : action.label}
                </button>
              ))}
            </>
          ) : simpleConfirmQuestion ? (
            <>
              {simpleConfirmQuestion.options
                .map((opt, idx) => ({ opt, idx }))
                // 约定首个选项为主操作（确认），渲染在右侧；其余为次要操作在左
                .sort((a, b) => Number(a.idx === 0) - Number(b.idx === 0))
                .map(({ opt, idx }) => {
                  const isPrimary = idx === 0;
                  return (
                    <button
                      key={idx}
                      type="button"
                      className="question-confirm-action"
                      data-testid={`question-option-0-${idx}`}
                      onClick={() => onSubmit({ answers: [[opt.label]] })}
                      disabled={submitting}
                      style={{
                        padding: `${space.sm + 1}px ${space.lg}px`,
                        borderRadius: radius.pill,
                        border: isPrimary ? "none" : `1px solid ${neutral[200]}`,
                        backgroundColor: isPrimary ? "var(--color-primary)" : "var(--color-surface)",
                        color: isPrimary ? "#FFFFFF" : neutral[700],
                        fontSize: fontSize.md,
                        fontWeight: isPrimary ? 500 : 400,
                        cursor: submitting ? "default" : "pointer",
                        opacity: submitting ? 0.6 : 1,
                        fontFamily: fontFamily.body,
                        transition: "background-color 140ms ease, border-color 140ms ease, opacity 140ms ease",
                        minWidth: 76,
                      }}
                    >
                      {submitting && isPrimary ? "处理中…" : opt.label}
                    </button>
                  );
                })}
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="question-reject"
                onClick={() => onSubmit({ answers: null })}
                disabled={submitting}
                style={{
                  padding: `${space.sm + 1}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: "1px solid transparent",
                  backgroundColor: "transparent",
                  color: neutral[500],
                  fontSize: fontSize.md,
                  cursor: submitting ? "default" : "pointer",
                  fontFamily: fontFamily.body,
                  transition: "color 140ms ease, background-color 140ms ease",
                }}
              >
                拒绝
              </button>
              <button
                type="button"
                data-testid="question-submit"
                onClick={() => onSubmit({ answers: buildAnswers() })}
                disabled={submitting || !canSubmit}
                style={{
                  padding: `${space.sm + 1}px ${space.lg}px`,
                  borderRadius: radius.pill,
                  border: "none",
                  backgroundColor: "var(--color-primary)",
                  color: "#FFFFFF",
                  fontSize: fontSize.md,
                  fontWeight: 500,
                  cursor: submitting || !canSubmit ? "default" : "pointer",
                  opacity: submitting || !canSubmit ? 0.6 : 1,
                  fontFamily: fontFamily.body,
                }}
              >
                {submitting ? "处理中…" : "确认"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
