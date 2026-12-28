/**
 * MsgParts：Agent 消息内容片段渲染器（T14 群聊流式展示增强）
 * =============================================
 * 将一条 agent 消息的 content.parts 按 10 篇 §2.2/§2.3 规则映射为 UI：
 * - reasoning / thinking → MsgThinking（思考折叠条，thinking 为 reasoning 别名）
 * - tool               → MsgTool（紧凑工具过程行四态；running secret_command + pending
 *                        secret_input question → awaiting-input，见 secretAwaiting prop）
 * - error              → MsgError（消息级错误）
 * - aborted            → MsgAborted（灰「已中断」）；按 10 篇 §2.3：中断时其余
 *                       未完成 Part 不渲染，仅显示中断灰条
 * - text               → 正文（ChatBubble agent 型，置底作为最终结论）；
 *                        streaming（status=processing）时正文改流式块渲染 + 「生成中」指示，
 *                        终态（sent）消息由 chat.message.new 替换后自动切换回 ChatBubble
 * - 其余类型（step-start/step-finish/patch 等内部片段）→ MsgUnknownPart 默认收起的
 *                       诊断行（B6，标注 part 类型，不再静默丢弃）
 * 空卡兜底：输入/输出皆零信息量（空串或字面 {} / []）的 tool part 不渲染——存量脏数据里
 *               成片「永久运行中 + 输入 {}」的卡片对用户零价值；豁免仍在流式推进的当前消息上的
 *               running 卡（进度反馈）与 secret_command awaiting-input 卡（用户操作入口）。
 *               另按 part.id 去重，重复快照只渲染最后一次（见 procPartsDeduped / toolView）。
 * 正文兜底：parts 无 text 片段时回退 content.text（T10 落库格式 { text, parts }，
 * 两者可能其一为空）；parts 全空时退化为普通 ChatBubble（Phase 2 mock 形态）。
 * 身份（B1）：本组件是单条 agent 消息唯一的身份出口——顶部一条 MessageIdentity
 * （头像/作者/时间各一次），过程片段与最终正文/附件全部作为其下的附属行，
 * 正文与附件路径传 showIdentity={false} 关闭 ChatBubble 自带身份。
 * 分组（B2）：grouped=true 时省略这条共享身份栏（上一条已是同一发送者），
 * 附属行缩进不变，正文/过程/流式 testid 与渲染路径不受影响。
 * 折叠（B11）：收起策略统一落在各子组件（thinking/tool/unknown/附件默认收起，
 * error/aborted 标题状态恒可见、仅超长 detail 默认展开可收起），本分发层不额外折叠。
 * data-testid 委托给各子组件（message-identity/msg-thinking/msg-tool/msg-error/
 * msg-aborted/msg-unknown-part/chat-bubble），token 引用统一走 src/theme/tokens.ts。
 */
"use client";
import { memo, useCallback, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import { type RoleKey, neutral, space, radius, fontSize, fontFamily } from "@/src/theme/tokens";
import { ChatBubble, Markdown, MessageIdentity } from "@/src/components/ui";
import type { ChatBubbleAttachment } from "@/src/components/ui";
import { LoadingDots } from "./loading-indicator";
import { MsgThinking } from "./msg-thinking";
import { MsgTool } from "./msg-tool";
import type { MsgToolStatus } from "./msg-tool";
import { MsgError } from "./msg-error";
import { MsgAborted } from "./msg-aborted";
import { MsgLineBox } from "./msg-line-box";
import { DshMessage } from "./dsh/dsh-message";
import { stripInjectedContext } from "@/lib/strip-injected-context";
import { findActiveStreamingPart } from "@/lib/streaming-parts";
import { EDIT_DIFF_INPUT_MAX_CHARS, isEditToolName } from "@/lib/edit-diff";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 附属行容器：过程片段与正文挂在共享身份栏之下，左缩进 = 头像 28 + 身份栏间距 8 */
const secondaryRows: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: space.sm,
  width: "100%",
  maxWidth: "100%",
  minWidth: 0,
  boxSizing: "border-box",
  paddingLeft: 36,
};

/** 连续 reasoning/tool 片段合并为一条折叠摘要的分段类型。 */
type ProcSegment =
  | { kind: "group"; items: Array<{ part: PartShape; i: number }> }
  | { kind: "single"; part: PartShape; i: number };

/** bubble 模式的过程/正文交替分段类型。 */
type BubbleSegment =
  | { kind: "proc"; items: Array<{ part: PartShape; i: number }> }
  | { kind: "text"; text: string };

/** 按 part.id 去重，保留最后一次快照（顺序取最后一次出现的位置）。模块级纯函数，避免每次渲染重建。 */
function dedupeById(items: PartShape[]): PartShape[] {
  const seen = new Set<string>();
  const out: PartShape[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const p = items[i];
    const id = typeof p.id === "string" && p.id.length > 0 ? p.id : undefined;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(p);
  }
  return out.reverse();
}

/** line 模式：part 文本（reasoning 兜底字段同 bubble 口径）。 */
function partText(p: PartShape): string {
  return p.text ?? p.summary ?? p.thoughts ?? p.detail ?? "";
}
function isSyntheticText(p: PartShape): boolean {
  return p.synthetic === true;
}
/** line 模式：text 盒展示文本（剥离注入上下文）；reasoning 盒原样。 */
function lineText(p: PartShape): string {
  return stripInjectedContext(partText(p));
}

/** 前端认识的 part 字段（后端 parts Json 透传，宽松读取防御未知字段）。 */
export interface PartShape {
  type?: string;
  /** part 唯一 id（serve 落盘形态）：同一 id 重复出现时按 id 去重，保留最后一次快照 */
  id?: string;
  state?: "pending" | "done";
  text?: string;
  /** serve 合成片段标记（如注入上下文）：line 模式的 text 盒跳过 synthetic 片段 */
  synthetic?: boolean;
  /** reasoning 兜底字段：部分 serve 模型 reasoning 内容落在 summary/thoughts/detail 而非 text。 */
  summary?: string;
  thoughts?: string;
  /** serve 标准 tool part 工具名（MCP 格式 `<serverName>_<toolName>`，如 vteam_task_context）。 */
  tool?: string;
  name?: string;
  status?: "running" | "success" | "failed";
  input?: string;
  output?: string;
  kind?: "retry" | "quota";
  detail?: string;
}

/** 工具 I/O 进入 DOM 的字符上限（A2）：折叠 summary/title 与展开 input/output 共用同一封顶。 */
export const TOOL_IO_MAX_CHARS = 2000;

/**
 * 工具输入/输出规范化为单行文本：对象/数组 JSON 序列化，字符串原样。
 * 默认超长（>2000 字符）只保留前 TOOL_IO_MAX_CHARS 个字符；编辑类工具可传入
 * 更大的解析上限，避免完整 JSON 被截断后 Diff 解析失败。
 */
export function formatToolIO(value: unknown, maxChars = TOOL_IO_MAX_CHARS): string {
  if (value === undefined || value === null) {
    return "";
  }
  // v2 流式工具入参事件把未完成的 JSON 文本包成 `{ text: '{"command":...' }`；
  // 展开成原始文本（完整 JSON 再解析成对象）后，折叠摘要才能直接展示当前命令。
  if (typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === "text" && typeof rec.text === "string") {
      const raw = rec.text;
      try {
        return formatToolIO(JSON.parse(raw), maxChars);
      } catch {
        return formatToolIO(raw, maxChars);
      }
    }
  }
  if (typeof value === "string") {
    return value.length > maxChars
      ? value.slice(0, maxChars)
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return serialized.length > maxChars
    ? serialized.slice(0, maxChars)
    : serialized;
}

/** serve tool part 状态值（completed 等）→ MsgTool 四态（running/success/failed/awaiting-input）。 */
export function toToolStatus(value: unknown): "running" | "success" | "failed" {
  const s = typeof value === "string" ? value.toLowerCase() : "";
  if (s === "running" || s === "streaming" || s === "pending" || s === "queued") {
    return "running";
  }
  if (s === "failed" || s === "error" || s === "aborted" || s === "cancelled") {
    return "failed";
  }
  // success / completed / done / 空 → success（serve 终态以 completed 落盘）
  return "success";
}

/** serve tool part 工具名（`<serverName>_<toolName>` 或裸名）是否敏感命令工具。 */
export function isSecretCommandPart(name: string): boolean {
  return name === "secret_command" || name.endsWith("_secret_command");
}

/** 工具 I/O 是否「零信息量」：空串，或字面空对象/空数组（`{}` / `[]`，含空白包裹形态）。 */
export function isEmptyToolIO(value: string): boolean {
  const t = value.trim();
  return t.length === 0 || t === "{}" || t === "[]";
}

export interface MsgPartsProps {
  parts: unknown[];
  bodyText?: string;
  /** 已解析的展示作者名（容器剔除裸 id）；缺省时由共享身份栏回落角色标签 */
  author?: string;
  role: RoleKey;
  time?: string;
  streaming?: boolean;
  /** 多附件（≤10）：透传给 ChatBubble / DshMessage，渲染为正文下方纵向多张附件卡。 */
  attachments?: ChatBubbleAttachment[];
  /** 产出物 → 文档站 slug（透传给 ChatBubble，让消息附件与附件清单打开同一界面）。 */
  resolveArtifactDoc?: (artifactId: string, taskId: string) => string | null;
  /** 无产出物归属的普通附件兜底文档站入口（透传）。 */
  fallbackDocsHref?: string | null;
  isMentionMe?: boolean;
  style?: CSSProperties;
  className?: string;
  /** 消息终态（sent/failed）：part 仍为 pending/running 时收敛显示，避免"运行中"卡死 */
  messageStatus?: string;
  /** B2 分组态：与上一条为同发送者连续消息时省略共享身份栏，过程行与正文缩进保持对齐 */
  grouped?: boolean;
  /** 仅渲染过程/正文块本身（成员历史聚合用）：不出身份栏、不加头像缩进，避免 native 再套 DSH。 */
  processOnly?: boolean;
  /** 成员历史聚合过程：渲染在身份栏之后、正文之前，避免摘要浮在头像上方。 */
  leadingProcess?: React.ReactNode;
  /** B8 头像缩写：调用方从已解析人名生成（lib/message-initials），只透传给共享身份栏 */
  initials?: string;
  /**
   * 敏感命令「等待填写」派生（sensitive-command-tool todo 8）：调用方判定当前消息所属
   * session 存在 pending `secret_input` question（来自 agent.question / GET /questions）后传入。
   * 本层只做两件事——仅对 running 的 `secret_command` tool part 升级为 awaiting-input，
   * 其余 part / 其余状态一律按原三态渲染。question resolve/reject/expire 或 tool part
   * 落终态时调用方把该 prop 收回（或本层因终态自然不命中），状态即清除。
   */
  secretAwaiting?: boolean;
  /**
   * 渲染变体：
   * - `"bubble"`（默认）= 既有群聊/回归路径：reasoning→MsgThinking、text→ChatBubble/流式块，字节不变；
   * - `"line"` = 旧私聊路径：把去重后的 part **按原顺序**逐个渲染成单行盒
   *   （reasoning→MsgLineBox tone=thinking、text→MsgLineBox tone=body、tool→MsgTool），
   *   streaming 与 sent 共用同一渲染，无 ChatBubble、无 msg-streaming、无「生成中」包裹层。
   * - `"dsh"` = **新私聊路径**（对齐 DSH Web）：委托 `chat/dsh/DshMessage`，正文走
   *   DSH 的 `MarkdownText`（真 Markdown + 代码块 + 流式增量解析），思考走折叠行、
   *   工具走 DSH 折叠卡。`line` 保留不删（老 e2e 与历史回归仍引用）。
   */
  variant?: "bubble" | "line" | "dsh";
}

function MsgPartsImpl({ parts, bodyText, author, role, time, streaming, attachments, resolveArtifactDoc, fallbackDocsHref, isMentionMe, style, className, messageStatus, grouped, processOnly = false, leadingProcess, initials, secretAwaiting, variant = "bubble" }: MsgPartsProps) {
  /** 多附件存在性（缺省 undefined / 空数组一律视为无附件，不渲染附件区、不参与有内容判定）。 */
  const hasAttachments = (attachments?.length ?? 0) > 0;
  const hasLeadingProcess = !!leadingProcess;
  /** 终态收敛：消息已 sent/failed 但 part 仍 pending/running → sent 收敛成功，failed 收敛失败 */
  const terminal = messageStatus === "sent" || messageStatus === "failed";
  const isStreaming = streaming === true || messageStatus === "processing";

  /**
   * tool part 的渲染视图（状态 + 规范化 I/O）；返回 null 表示该卡片不予渲染。
   *
   * 空卡兜底：输入与输出都「零信息量」（空串 / 字面 `{}` / `[]`）的 tool part 不渲染——
   * 存量脏数据里成片「永久运行中 + 输入 {}」的卡片对用户零价值，且消息终态收敛后不会自愈。
   * 两条豁免：① 仍在流式推进的当前消息上的 running 卡（进度反馈不能闪断）；
   * ② `secret_command` 等待填写卡（用户唯一的操作入口）。
   *
   * 失败卡兜底：serve 对**出错的工具调用**只落 `state.error`、没有 `state.output`
   * （实测 2026-10-13：MCP -32602 校验错误 → part status=error + error 字段）。
   * 此前只渲染 output，导致「失败卡 +（无输出）」把错误原因整个丢掉——出错时
   * 用 error 文本充当输出展示（MCP 错误文案对模型/用户都是唯一线索）。
   */
  const toolView = useCallback(
    (p: PartShape): { name: string; status: MsgToolStatus; input: string; output: string } | null => {
      const rawState = p.state;
      const state =
        rawState !== undefined && rawState !== null && typeof rawState === "object"
          ? (rawState as unknown as Record<string, unknown>)
          : undefined;
      const name = String(p.tool ?? p.name ?? "工具");
      let status: MsgToolStatus = toToolStatus(state?.status ?? p.status);
      if (terminal && status === "running") {
        status = messageStatus === "failed" ? "failed" : "success";
      }
      // awaiting-input 只在「仍在 running」时成立：question 已收敛或 part 已终态都不命中
      if (secretAwaiting && status === "running" && isSecretCommandPart(name)) {
        status = "awaiting-input";
      }
      const live = status === "running" && isStreaming;
      const errorText = typeof state?.error === "string" ? state.error : "";
      const input = formatToolIO(
        state?.input,
        isEditToolName(name) ? EDIT_DIFF_INPUT_MAX_CHARS : TOOL_IO_MAX_CHARS,
      );
      const output = formatToolIO(state?.output) || errorText;
      if (
        status !== "awaiting-input" &&
        !live &&
        isEmptyToolIO(input) &&
        isEmptyToolIO(output)
      ) {
        return null;
      }
      return { name, status, input, output };
    },
    [terminal, messageStatus, secretAwaiting, isStreaming],
  );

  /** 所有重派生（去重 / stripInjectedContext / 分段 / toolView）只在输入变化时计算一次。 */
  const derived = useMemo(() => {
    const empty = {
      aborted: undefined as PartShape | undefined,
      procPartsDeduped: [] as PartShape[],
      linePartsDeduped: [] as PartShape[],
      cleanBody: "",
      procSegments: [] as ProcSegment[],
      activeReasoning: undefined as PartShape | undefined,
      lineBodyFallback: "",
      bubbleSegments: [] as BubbleSegment[],
      lastTextIndex: -1,
      bubbleHasContent: false,
      hasContent: false,
    };
    // DSH 变体整条委托给 DshMessage，无需做 bubble/line 的派生。
    if (variant === "dsh") return empty;

    const list = (parts ?? []) as PartShape[];
    // 中断独占：aborted 时其余未完成 Part 不渲染（10 篇 §2.3）
    const aborted = list.find((p) => p.type === "aborted");
    if (aborted) return { ...empty, aborted };

    const procParts = list.filter((p) => p.type !== "text");
    const textParts = list.filter((p) => p.type === "text");
    // 按 part.id 去重，保留最后一次快照（顺序取最后一次出现的位置）：
    // 历史脏数据里同一次工具调用会重复落多个快照，逐个渲染会让同一次调用出现多张卡。
    const procPartsDeduped = dedupeById(procParts);
    // line 模式：对**全部** part（含 text）按原顺序去重，一个 part 一个盒。
    const linePartsDeduped = dedupeById(list);
    const body = textParts.map((t) => t.text ?? "").join("\n") || bodyText || "";
    const cleanBody = stripInjectedContext(body);

    /** 连续 reasoning/tool 片段合并为一条折叠摘要（避免一长串工具卡刷屏）。 */
    const procSegments: ProcSegment[] = [];
    {
      let run: Array<{ part: PartShape; i: number }> = [];
      const isSecondary = (p: PartShape) =>
        p.type === "reasoning" || p.type === "thinking" || p.type === "tool";
      procPartsDeduped.forEach((p, i) => {
        if (isSecondary(p)) {
          run.push({ part: p, i });
        } else {
          if (run.length > 1) procSegments.push({ kind: "group", items: run });
          else if (run.length === 1) procSegments.push({ kind: "single", part: run[0].part, i: run[0].i });
          run = [];
          procSegments.push({ kind: "single", part: p, i });
        }
      });
      if (run.length > 1) procSegments.push({ kind: "group", items: run });
      else if (run.length === 1) procSegments.push({ kind: "single", part: run[0].part, i: run[0].i });
    }

    /**
     * reasoning 状态推断：serve 的 reasoning 通常没有 state，必须结合后续 part 判断。
     * 只要它后面已经出现工具、正文或错误，就说明模型已离开思考阶段，不能继续显示思考中。
     */
    const activeReasoning = findActiveStreamingPart(
      linePartsDeduped,
      isStreaming,
      "reasoning",
    );
    /** line 模式：该 part 是否渲染出可见盒（tool 走 toolView 空卡兜底，unknown 不渲染）。 */
    const lineRenderable = (p: PartShape): boolean => {
      const t = p.type ?? "";
      if (t === "reasoning" || t === "thinking") return partText(p).trim().length > 0;
      if (t === "text") return !isSyntheticText(p) && lineText(p).trim().length > 0;
      if (t === "tool") return toolView(p) !== null;
      return t === "error";
    };
    // line 模式兜底：parts 无 text 片段（或全被跳过）时，正文回落 content.text，
    // 否则仅含 content.text 的历史私聊消息会整条消失（T10 落库 { text, parts } 两者可能其一为空）。
    const hasRenderableText = linePartsDeduped.some(lineRenderable);
    const lineBodyFallback = !hasRenderableText && cleanBody.length > 0 ? cleanBody : "";
    /**
     * bubble 模式：按 parts **原始顺序**交替输出「过程摘要 → 正文 → 过程摘要 → 正文」。
     * 旧实现把所有 process 合并到顶部、所有正文拼成一段，多个正文段会粘在一起，
     * 也看不到正文前后的思考/工具边界。
     */
    const bubbleSegments: BubbleSegment[] = [];
    const procIndexByPart = new Map<PartShape, number>(
      procPartsDeduped.map((p, i) => [p, i]),
    );
    {
      let run: Array<{ part: PartShape; i: number }> = [];
      const flush = (): void => {
        if (run.length > 0) {
          bubbleSegments.push({ kind: "proc", items: run });
          run = [];
        }
      };
      for (const p of linePartsDeduped) {
        const t = p.type ?? "";
        if (t === "text") {
          if (isSyntheticText(p)) continue;
          const txt = stripInjectedContext(partText(p));
          if (txt.trim().length === 0) continue;
          flush();
          bubbleSegments.push({ kind: "text", text: txt });
          continue;
        }
        if (t === "reasoning" || t === "thinking") {
          if (partText(p).trim().length === 0) continue;
          run.push({ part: p, i: procIndexByPart.get(p) ?? -1 });
          continue;
        }
        if (t === "tool") {
          if (!toolView(p)) continue;
          run.push({ part: p, i: procIndexByPart.get(p) ?? -1 });
          continue;
        }
        if (t === "error") {
          run.push({ part: p, i: procIndexByPart.get(p) ?? -1 });
        }
      }
      flush();
      if (
        !bubbleSegments.some((seg) => seg.kind === "text") &&
        cleanBody.trim().length > 0
      ) {
        bubbleSegments.push({ kind: "text", text: cleanBody });
      }
    }
    const lastTextIndex = bubbleSegments.reduce(
      (last, s, idx) => (s.kind === "text" ? idx : last),
      -1,
    );
    const bubbleHasContent =
      bubbleSegments.length > 0 || hasAttachments || hasLeadingProcess;
    const hasContent =
      variant === "line"
        ? hasAttachments ||
          linePartsDeduped.some(lineRenderable) ||
          lineBodyFallback.length > 0
        : bubbleHasContent;
    return {
      aborted: undefined,
      procPartsDeduped,
      linePartsDeduped,
      cleanBody,
      procSegments,
      activeReasoning,
      lineBodyFallback,
      bubbleSegments,
      lastTextIndex,
      bubbleHasContent,
      hasContent,
    };
  }, [parts, bodyText, toolView, isStreaming, hasAttachments, hasLeadingProcess, variant]);

  // DSH 变体整条委托：本组件不认识它，避免把两套 part 语义混在一处。
  // 放在最前面（先于 aborted 判断）—— DshMessage 内部自己处理中断独占分支，
  // 保证 dsh 路径只有一个渲染入口。
  if (variant === "dsh") {
    return (
      <DshMessage
        parts={parts}
        bodyText={bodyText}
        author={author}
        role={role}
        time={time}
        streaming={streaming}
        messageStatus={messageStatus}
        secretAwaiting={secretAwaiting}
        attachments={attachments}
        isMentionMe={isMentionMe}
        grouped={grouped}
        leadingProcess={leadingProcess}
        initials={initials}
        style={style}
        className={className}
      />
    );
  }

  const { aborted } = derived;
  if (aborted) {
    return (
      <div className={className} style={{ display: "flex", flexDirection: "column", gap: space.sm, ...style }}>
        {!grouped && <MessageIdentity author={author} role={role} time={time} initials={initials} />}
        <div style={secondaryRows}>
          <MsgAborted detail={aborted.detail ?? "用户中断"} />
        </div>
      </div>
    );
  }

  const { linePartsDeduped, activeReasoning, lineBodyFallback, bubbleSegments, lastTextIndex, hasContent } = derived;

  if (!hasContent) {
    return null;
  }

  /** bubble 正文段渲染：流式只对最后一段显示“生成中”，失败只把最后一段标红。 */
  const renderTextBlock = (text: string, key: string, isLast: boolean): React.ReactNode => {
    if (streaming && isLast) {
      return (
        <div
          key={key}
          data-testid="msg-streaming"
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            maxWidth: "78%",
            alignSelf: "flex-start",
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[200]}`,
            ...baseFont,
          }}
        >
          <span
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: fontSize.md,
              color: neutral[700],
              lineHeight: 1.6,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            <Markdown>{text}</Markdown>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            <LoadingDots color={neutral[500]} testid="msg-streaming-dots" />
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>生成中</span>
          </span>
        </div>
      );
    }
    if (messageStatus === "failed" && isLast) {
      return <MsgError key={key} kind="failed" detail={text} />;
    }
    return (
      <ChatBubble
        key={key}
        showIdentity={false}
        text={text}
        type="agent"
        author={author}
        role={role}
        time={time}
        attachments={attachments}
        resolveArtifactDoc={resolveArtifactDoc}
        fallbackDocsHref={fallbackDocsHref}
        isMentionMe={isMentionMe}
      />
    );
  };

  return (
    <div
      className={className}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        ...style,
      }}
    >
      {!processOnly && !grouped && <MessageIdentity author={author} role={role} time={time} initials={initials} />}
      <div style={processOnly ? undefined : secondaryRows}>
        {leadingProcess}
        {variant === "line" ? (
          <>
            {linePartsDeduped.map((p, i) => {
              const key = p.id ?? i;
              const t = p.type ?? "";
              if (t === "reasoning" || t === "thinking") {
                const text = partText(p);
                if (text.trim().length === 0) return null;
                return <MsgLineBox key={key} tone="thinking" text={text} />;
              }
              if (t === "text") {
                if (isSyntheticText(p)) return null;
                const text = lineText(p);
                if (text.trim().length === 0) return null;
                return <MsgLineBox key={key} tone="body" text={text} />;
              }
              if (t === "tool") {
                const view = toolView(p);
                if (!view) return null;
                return (
                  <MsgTool
                    key={key}
                    name={view.name}
                    status={view.status}
                    input={view.input}
                    output={view.output}
                  />
                );
              }
              if (t === "error") {
                return <MsgError key={key} kind={p.kind ?? "retry"} detail={p.detail ?? "处理失败"} />;
              }
              return null;
            })}
            {lineBodyFallback ? (
              <MsgLineBox key="line-body-fallback" tone="body" text={lineBodyFallback} />
            ) : null}
            {hasAttachments ? (
              <ChatBubble showIdentity={false} text="" type="agent" author={author} role={role} time={time} attachments={attachments} resolveArtifactDoc={resolveArtifactDoc} isMentionMe={isMentionMe} />
            ) : null}
          </>
        ) : (
          <>
            {bubbleSegments.map((seg, si) => {
              if (seg.kind === "proc") {
                return seg.items.length > 1 ? (
                  <ProcessGroup
                    key={`proc-${si}`}
                    items={seg.items}
                    streaming={isStreaming}
                    renderItem={(p, i) => renderProcPart(p, i, isStreaming, activeReasoning, toolView)}
                  />
                ) : (
                  renderProcPart(seg.items[0].part, seg.items[0].i, isStreaming, activeReasoning, toolView)
                );
              }
              return renderTextBlock(seg.text, `text-${si}`, si === lastTextIndex);
            })}
            {hasAttachments && !bubbleSegments.some((seg) => seg.kind === "text") ? (
              <ChatBubble
                showIdentity={false}
                text=""
                type="agent"
                author={author}
                role={role}
                time={time}
                attachments={attachments}
                resolveArtifactDoc={resolveArtifactDoc}
                fallbackDocsHref={fallbackDocsHref}
                isMentionMe={isMentionMe}
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** 默认浅比较即可：streaming / messageStatus / parts 任一变化都会正常重渲染。 */
export const MsgParts = memo(MsgPartsImpl);
MsgParts.displayName = "MsgParts";
/** 渲染单个过程片段（thinking / tool / error）。 */
function renderProcPart(
  p: PartShape,
  i: number,
  isStreaming: boolean,
  activeReasoning: PartShape | undefined,
  toolView: (p: PartShape) => { name: string; status: MsgToolStatus; input?: string; output?: string } | null,
): React.ReactNode {
  if (p.type === "reasoning" || p.type === "thinking") {
    if (!p.text && !p.summary && !p.thoughts && !p.detail) return null;
    return (
      <MsgThinking
        key={i}
        state={p.state ?? (isStreaming && p === activeReasoning ? "pending" : "done")}
        text={p.text ?? p.summary ?? p.thoughts ?? p.detail ?? ""}
      />
    );
  }
  if (p.type === "tool") {
    const view = toolView(p);
    if (!view) return null;
    return <MsgTool key={i} name={view.name} status={view.status} input={view.input ?? ""} output={view.output ?? ""} />;
  }
  if (p.type === "error") {
    return <MsgError key={i} kind={p.kind ?? "retry"} detail={p.detail ?? "处理失败"} />;
  }
  return null;
}

/** 连续「思考/工具调用」合并为一条可展开的摘要行，默认收起。 */
function ProcessGroup({
  items,
  streaming,
  renderItem,
}: {
  items: Array<{ part: PartShape; i: number }>;
  streaming: boolean;
  renderItem: (p: PartShape, i: number) => React.ReactNode;
}) {
  /** null=跟随流式状态；用户手动点过之后以用户选择为准。 */
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? streaming;
  const tools = items.filter((x) => x.part.type === "tool").length;
  const thinks = items.length - tools;
  const partsText: string[] = [];
  if (tools > 0) partsText.push(`${tools} 次工具调用`);
  if (thinks > 0) partsText.push(`${thinks} 段思考`);
  const label = `过程 · ${partsText.join(" · ")}`;
  return (
    <div
      data-testid="msg-process-group"
      data-state={open ? "expanded" : "collapsed"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        alignSelf: "stretch",
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setManual((prev) => !(prev ?? streaming))}
        style={{ display: "flex", alignItems: "center", gap: 8, alignSelf: "flex-start", minHeight: 24, border: "none", background: "none", cursor: "pointer", padding: "2px 0", color: neutral[500], fontSize: fontSize.xs, fontFamily: fontFamily.body }}
      >
        <span aria-hidden style={{ color: neutral[500] }}>{open ? "▾" : "▸"}</span>
        <span>{label}</span>
        {streaming ? <span style={{ color: neutral[500] }}>· 进行中</span> : null}
      </button>
      {open && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 2,
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
          }}
        >
          {items.map((x) => renderItem(x.part, x.i))}
        </div>
      )}
    </div>
  );
}
