"use client";

/**
 * ChatBubble：消息气泡（user=右对齐蓝 / agent=左对齐白卡带角色 / system=居中灰）
 *
 * 从 docs/agent-platform/prototypes/_shared/components.tsx 原样迁移。
 * 结构 / 样式 / data-testid 与原型一致；token 引用统一走 src/theme/tokens.ts。
 *
 * B7（复选框 10）：user 消息带 status 且取值 ∈ sending/sent/failed 时，在气泡体下方的
 * 文档流里渲染一条 data-testid="chat-bubble-status"（data-status=取值、role="status"、
 * 11px 元信息级）的轻量状态标记；它是正文之外的兄弟节点，不覆盖、不挤压正文。
 * B8（复选框 10）：可选 initials 由调用方用 lib/message-initials 从已解析人名生成，
 * 未传时 AgentAvatar 回落角色字母——组件自身不接触 senderId/instanceId。
 * 多附件：attachments 数组（≤10）在气泡正文下方纵向渲染多张 AttachmentCard，外包一层
 * data-testid="message-attachment" 容器；单条的 AttachmentCard testid / 折叠行为与改造前一致，
 * 未传或空数组时不渲染附件区。带附件的气泡最大宽度收窄到 520px（与单附件时期一致）。
 */
import { memo, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import {
  type RoleKey,
  roles,
  roleText,
  neutral,
  mention,
  space,
  radius,
  fontSize,
  messageFontSize,
  messageFontWeight,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import { AgentAvatar } from "./agent-avatar";
import { authorRoleDisplay } from "@/lib/author-role-display";
import { stripInjectedContext } from "@/lib/strip-injected-context";
import { Markdown } from "./markdown";
import {
  ATTACHMENT_DETAIL_COLLAPSE_CHARS,
  ATTACHMENT_NAME_HEAD_CHARS,
  headChars,
} from "./collapse-policy";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

export type ChatMessageType = "user" | "agent" | "system";

/** 附件元数据（多附件契约 `attachments[]` 元素；与 POST /uploads 响应同形，size 可选）。 */
export interface ChatBubbleAttachment {
  url: string;
  name: string;
  size?: number;
  ext: string;
  /**
   * 产出物归属（2026-11-20）：**产出物挂附件时**才有值。
   *
   * 有这个字段 ⇒ 点击走完整文档站 `/docs/:taskId?doc=<slug>`，与右侧附件清单
   * **完全同一个界面**；没有（用户上传的普通文件）⇒ 回退旧预览页 `/docs/file?url=`。
   */
  artifactId?: string;
  taskId?: string;
}

export interface ChatBubbleProps {
  text: string;
  type?: ChatMessageType;
  author?: string;
  role?: RoleKey;
  time?: string;
  /** 多附件（≤10）：按顺序在气泡内纵向渲染多张 AttachmentCard；缺省/空数组不渲染。 */
  attachments?: ChatBubbleAttachment[];
  /**
   * 产出物 slug 解析器（可选）：把「任务 + 产出物」映射成文档站 `?doc=` 的 slug。
   *
   * 为什么由调用方注入：slug 规则（`docIdFor`）需要**该任务全部产出物**做同名去重，
   * 气泡组件不该为一个链接去拉全量列表。调用方（会话页）已有该查询，直接传下来。
   * 返回 null/缺省 ⇒ 回退旧预览页（保持既有行为，不因缺数据而打不开）。
   */
  resolveArtifactDoc?: (artifactId: string, taskId: string) => string | null;
  /**
   * 兜底文档站入口（可选）：无产出物归属的普通附件，点开时跳到该团队的文档站，
   * 而不是独立的 `/docs/file?url=` 简陋页（用户反馈：那个页面和文档站不一致、
   * 返回也不对）。为 null/缺省时才回退旧预览页。
   */
  fallbackDocsHref?: string | null;
  isMentionMe?: boolean;
  /** 外部渠道消息：senderType==='external' 时展示“外部渠道”徽章 */
  senderType?: string;
  /** false=不渲染自身头像/作者行/时间（MsgParts 由共享身份栏出一次身份，避免二次身份）；默认 true */
  showIdentity?: boolean;
  /** B7 用户消息状态：sending/sent/failed 时渲染轻量状态标记；其余状态与非 user 消息一律不渲染 */
  status?: string;
  /** B8 头像缩写：调用方从已解析人名生成（lib/message-initials）；未传时 AgentAvatar 回落角色字母 */
  initials?: string;
  /**
   * 连续相同 system 消息的合并计数（×N 徽章）：仅 type="system" 且 >1 时生效，
   * 渲染在时间戳旁；agent/user 消息一律不渲染该徽章（既有渲染不变）。
   * 合并元数据由 lib/system-message-grouping 在渲染期派生。
   */
  repeatCount?: number;
  style?: CSSProperties;
  className?: string;
}

/** 图片附件判定：扩展名 ∈ 浏览器可内嵌渲染的图片集（其余走文件下载）。 */
const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif"];

/**
 * 正文折叠阈值（A1）：严格大于 800 字符才折叠；折叠态 clamp 10 行，
 * bubbleBase 行高 1.6 → maxHeight 10 × 1.6em = 16em。
 */
export const CHAT_COLLAPSE_THRESHOLD = 800;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * B7 用户消息状态标记：白名单只认 sending/sent/failed（逐值比较，不走 `in`，避开原型链误命中）；
 * pending/processing/completed/未知状态与缺省状态一律返回 null → 不渲染任何标记。
 */
function userMessageStatus(status?: string): { key: string; label: string } | null {
  if (status === "sending") return { key: status, label: "发送中…" };
  if (status === "sent") return { key: status, label: "已发送" };
  if (status === "failed") return { key: status, label: "发送失败" };
  return null;
}

function ChatBubbleImpl({
  text,
  type = "agent",
  author,
  role,
  time,
  attachments,
  resolveArtifactDoc,
  fallbackDocsHref,
  isMentionMe,
  senderType,
  showIdentity = true,
  status,
  initials,
  repeatCount,
  style,
  className,
}: ChatBubbleProps) {
  const isUser = type === "user";
  const isSystem = type === "system";
  // 区分「缺省」与「非法」：缺省（外部渠道消息）不回落，避免挂假「开发者」标签（见下）；
  // 非法/未知值（脏数据）回落 developer —— 与 AgentAvatar 的 `roles[safeRole] ?? roles.developer`
  // 同口径，否则出现「头像开发者色、旁边无角色标签」且 roleText[非法] 取到 undefined。
  const roleTheme = role ? (roles[role] ?? roles.developer) : null;
  const roleColor = role ? (roleText[role] ?? roleText.developer) : neutral[500];
  /**
   * B5：身份行主文本 + 并列角色标签（author 已由容器解析，裸 id 不在本组件职责内）。
   *
   * `role` 缺省时角色标签传空串而非回落 developer：外部渠道消息（企微）没有平台角色，
   * 回落 developer 会让「GuoLong」旁边并排挂一个假的「开发者」标签——该消息曾因此被
   * 整体误显示为「开发者」。author 为空时 `authorRoleDisplay` 仍会回落到 label，此时
   * 空串会让 primary 也为空，由调用方保证 author 非空（外部消息的 author 取 senderId）。
   */
  const display = authorRoleDisplay(author, roleTheme ? roleTheme.label : "");
  /** B7：仅 user + sending/sent/failed 三个白名单取值出标记 */
  const statusMarker = isUser ? userMessageStatus(status) : null;
  /** ×N 合并徽章：仅 system 生效（见 repeatCount 注释），agent/user 气泡不渲染。 */
  const showRepeatCount =
    isSystem && typeof repeatCount === "number" && repeatCount > 1;
  /** 多附件：调用方可能传 undefined，统一收敛成数组；空数组 = 无附件，整块不渲染。 */
  const attachmentList = attachments ?? [];
  const hasAttachments = attachmentList.length > 0;
  const [expanded, setExpanded] = useState(false);

  const bubbleBase: CSSProperties = {
    width: "fit-content",
    maxWidth: "100%",
    minWidth: 0,
    overflowWrap: "break-word",
    padding: `${space.md}px ${space.lg}px`,
    borderRadius: radius.lg,
    fontSize: messageFontSize.body,
    lineHeight: 1.6,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    ...baseFont,
  };

  if (isSystem) {
    // B4 降噪：system 行独立容器，不复用正文 bubbleBase（正文 14px / 12-16px 内边距 / 左对齐卡片）。
    // 非颜色区隔：11px 元信息字号、居中、虚线细边、4-12px 收窄内边距 + 4-8px 独立外边距节奏。
    // B12：提前 return 不再吞掉 time —— 传入时在 pill 内按元信息样式渲染，不加回身份/头像。
    return (
      <div
        data-testid="chat-bubble"
        data-type="system"
        className={className}
        style={{
          display: "flex",
          justifyContent: "center",
          margin: `${space.xs}px ${space.sm}px`,
          ...style,
        }}
      >
        <div
          style={{
            maxWidth: "100%",
            minWidth: 0,
            overflowWrap: "break-word",
            padding: `${space.xs}px ${space.md}px`,
            borderRadius: radius.pill,
            border: `1px dashed ${neutral[200]}`,
            backgroundColor: neutral[100],
            color: neutral[500],
            fontSize: messageFontSize.meta,
            lineHeight: 1.5,
            textAlign: "center",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            ...baseFont,
          }}
        >
          {stripInjectedContext(text)}
          {time || showRepeatCount ? (
            <span
              data-testid="chat-bubble-time"
              style={{
                display: "block",
                marginTop: space.xs,
                fontSize: messageFontSize.meta,
                color: neutral[500],
                lineHeight: 1.4,
                ...baseFont,
              }}
            >
              {time}
              {showRepeatCount ? (
                <span
                  data-testid="chat-bubble-repeat-count"
                  title={`${repeatCount} 条连续相同的系统消息`}
                  style={{
                    marginLeft: time ? space.xs : 0,
                    color: neutral[400],
                  }}
                >
                  ×{repeatCount}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  // 外部渠道消息**总是**渲染身份行：它代表「某个外部联系人说过话」，
  // 即使 senderId 是裸 id 被 B9 过滤掉（author=undefined）也要给一行中性兜底
  // （`authorRoleDisplay` 会回落「外部用户」），而不是整行消失——否则那条消息
  // 看起来像是自己说的（B5 用例实测：过滤掉裸 id 后身份行直接不见了）。
  const showHeader =
    showIdentity && !isUser && (author || roleTheme || senderType === "external");
  const hasText = text.trim().length > 0;
  const needsCollapse = hasText && text.length > CHAT_COLLAPSE_THRESHOLD;
  return (
    <div
      data-testid="chat-bubble"
      data-type={type}
      className={className}
      style={{
        display: "flex",
        flexDirection: isUser ? "row-reverse" : "row",
        alignItems: "flex-start",
        gap: space.sm,
        justifyContent: isUser ? "flex-end" : "flex-start",
        alignSelf: isUser ? "flex-end" : "flex-start",
        maxWidth: "78%",
        minWidth: 0,
        ...style,
      }}
    >
      {!isUser && showIdentity && (
        <AgentAvatar
          role={role ?? "developer"}
          initials={initials}
          size="sm"
          dot={false}
          style={{
            marginTop: 2,
            boxShadow: roleTheme
              ? `0 0 0 3px color-mix(in srgb, ${roleColor} 16%, transparent)`
              : undefined,
          }}
        />
      )}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: isUser ? "flex-end" : "flex-start",
          gap: space.xs,
          maxWidth: "100%",
          minWidth: 0,
        }}
      >
        {showHeader && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "baseline",
              gap: space.xs,
              flexWrap: "wrap",
              ...baseFont,
            }}
          >
            <span
              data-testid="chat-bubble-author"
              style={{
                fontSize: messageFontSize.identity,
                color: roleColor,
                fontWeight: messageFontWeight.identity,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                ...baseFont,
              }}
            >
              <span>{display.primary}</span>
              {display.roleLabel !== null && (
                <span
                  data-testid="message-identity-role"
                  style={{
                    fontSize: messageFontSize.identity,
                    fontWeight: 500,
                    color: neutral[600],
                    lineHeight: 1.4,
                    ...baseFont,
                  }}
                >
                  · {display.roleLabel}
                </span>
              )}
              {senderType === "external" && (
                <span
                  data-testid="external-channel-badge"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    padding: "1px 6px",
                    borderRadius: 999,
                    backgroundColor: neutral[100],
                    border: `1px solid ${neutral[200]}`,
                    color: neutral[500],
                    fontSize: 12,
                    fontWeight: 600,
                    lineHeight: 1.4,
                    whiteSpace: "nowrap",
                  }}
                >
                  外部渠道
                </span>
              )}
            </span>
            {time ? (
              <span
                data-testid="chat-bubble-time"
                style={{
                  fontSize: messageFontSize.meta,
                  color: neutral[500],
                  lineHeight: 1.4,
                  ...baseFont,
                }}
              >
                · {time}
              </span>
            ) : null}
          </span>
        )}
        {isMentionMe && !isUser && !isSystem && (
          <span
            data-testid="mention-me-badge"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              fontSize: 12,
              color: mention.text,
              backgroundColor: mention.bg,
              border: `1px solid ${mention.border}`,
              borderRadius: 4,
              padding: "1px 6px",
              fontWeight: 600,
            }}
          >
            ★ @你
          </span>
        )}
        {(hasText || hasAttachments) && (
          <div
            style={
              isUser
                ? {
                    ...bubbleBase,
                    backgroundColor: "var(--color-primary)",
                    color: "#FFFFFF",
                    borderTopRightRadius: radius.sm,
                    boxShadow: shadow.sm,
                    overflow: "hidden",
                    maxWidth: hasAttachments ? 520 : "100%",
                  }
                : {
                    ...bubbleBase,
                    backgroundColor: isMentionMe ? mention.bg : "var(--color-surface)",
                    color: neutral[800],
                    border: isMentionMe ? `1px solid ${mention.border}` : `1px solid ${neutral[200]}`,
                    // 角色色语义（P2-3）：Agent 消息左缘用角色色细条标识发言者身份，
                    // 长内容/滚动时即使头像与作者行在视口外也能分辨是谁在说话。
                    borderLeft: isMentionMe
                      ? `3px solid ${mention.accent}`
                      : `3px solid ${roleColor}`,
                    borderTopLeftRadius: radius.sm,
                    boxShadow: isMentionMe ? `0 0 0 1px color-mix(in srgb, var(--color-primary) 15%, transparent)` : shadow.sm,
                    overflow: "hidden",
                    maxWidth: hasAttachments ? 520 : "100%",
                  }
            }
          >
            {hasText && (
              <>
                <div
                  data-testid="chat-bubble-content"
                  style={
                    (needsCollapse && !expanded
                      ? {
                          display: "-webkit-box",
                          WebkitLineClamp: 10,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                          maxHeight: "16em",
                        }
                      : undefined) as unknown as CSSProperties
                  }
                >
                  {isUser || isSystem ? (
                    stripInjectedContext(text)
                  ) : (
                    <Markdown>{stripInjectedContext(text)}</Markdown>
                  )}
                </div>
                {needsCollapse && (
                  <button
                    type="button"
                    data-testid="chat-bubble-toggle"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    style={{
                      marginTop: space.xs,
                      padding: 0,
                      border: "none",
                      background: "none",
                      color: isUser ? "rgba(255,255,255,0.9)" : mention.text,
                      fontSize: fontSize.sm,
                      fontWeight: 500,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                      textDecoration: "underline",
                    }}
                  >
                    {expanded ? "收起 ▲" : "展开 ▼"}
                  </button>
                )}
              </>
            )}
            {hasAttachments && (
              <div
                data-testid="message-attachment"
                style={{
                  marginTop: hasText ? space.md : 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: space.sm,
                  minWidth: 0,
                }}
              >
                {/* 多附件：纵向逐条渲染，单条仍走 AttachmentCard 原渲染链路（testid/折叠语义不变） */}
                {attachmentList.map((item, i) => (
                  <AttachmentCard
                    key={`${item.url}-${i}`}
                    attachment={item}
                    isUser={isUser}
                    embedded
                    resolveArtifactDoc={resolveArtifactDoc}
                    fallbackDocsHref={fallbackDocsHref}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {statusMarker && (
          <span
            data-testid="chat-bubble-status"
            data-status={statusMarker.key}
            role="status"
            style={{
              display: "inline-flex",
              alignItems: "center",
              fontSize: messageFontSize.meta,
              lineHeight: 1.4,
              // tokens.ts 无 danger/error 语义色：沿用仓库既有错误红 #DC2626（发送失败/加载失败同色）
              color: statusMarker.key === "failed" ? "var(--color-danger-text)" : neutral[500],
              ...baseFont,
            }}
          >
            {statusMarker.label}
          </span>
        )}
      </div>
    </div>
  );
}

/** 默认浅比较即可：text / status / streaming 相关 prop 变化都会正常重渲染。 */
export const ChatBubble = memo(ChatBubbleImpl);
ChatBubble.displayName = "ChatBubble";

/** 附件卡片：图片内嵌预览（attachment-image）/ 文件下载链接（attachment-file）。
 *  embedded=true（气泡内/过程片段内）不带外层卡片；embedded=false 时自带 message-attachment 容器。
 *  多附件由调用方逐条渲染本组件并自行提供外层容器（ChatBubble 即如此）。
 *  B11：非图片且文件名超过 ATTACHMENT_DETAIL_COLLAPSE_CHARS 时附件详情默认收起——
 *  收起态只渲染 attachment-summary（徽标 + 名字头部 + 大小）与 attachment-detail-toggle，
 *  完整 attachment-file 链接只有展开后才进 DOM；图片与短文件名走原路径，零开关。 */
function AttachmentCardImpl({
  attachment,
  isUser,
  embedded = false,
  resolveArtifactDoc,
  fallbackDocsHref,
}: {
  attachment: ChatBubbleAttachment;
  isUser: boolean;
  embedded?: boolean;
  /** 产出物 → 文档站 slug（见 ChatBubbleProps.resolveArtifactDoc 注释）。 */
  resolveArtifactDoc?: ChatBubbleProps["resolveArtifactDoc"];
  /** 无产出物归属时的兜底文档站入口（见 ChatBubbleProps.fallbackDocsHref）。 */
  fallbackDocsHref?: string | null;
}) {
  const isImage = (IMAGE_EXTS as readonly string[]).includes(
    attachment.ext.toLowerCase(),
  );
  const collapsible = !isImage && attachment.name.length > ATTACHMENT_DETAIL_COLLAPSE_CHARS;
  const [zoomed, setZoomed] = useState(false);
  const [detailOpen, setDetailOpen] = useState(!collapsible);
  useEffect(() => {
    if (!zoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomed(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomed]);

  const badge = (
    <span
      aria-hidden
      style={{
        flexShrink: 0,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 28,
        height: 28,
        borderRadius: radius.sm,
        backgroundColor: isUser ? "rgba(255,255,255,0.2)" : "color-mix(in srgb, var(--color-primary) 18%, transparent)",
        color: "var(--color-primary)",
        fontSize: fontSize.xs,
        fontWeight: 600,
      }}
    >
      {attachment.ext.slice(0, 3).toUpperCase()}
    </span>
  );

  const fullLabel = (
    <span style={{ minWidth: 0 }}>
      <span
        style={{
          display: "block",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          lineHeight: 1.4,
        }}
      >
        {attachment.name}
      </span>
      {typeof attachment.size === "number" && (
        <span
          style={{
            display: "block",
            fontSize: fontSize.xs,
            color: isUser ? "rgba(255,255,255,0.75)" : neutral[500],
            lineHeight: 1.4,
          }}
        >
          {formatFileSize(attachment.size)}
        </span>
      )}
    </span>
  );

  const detailToggle = (
    <button
      type="button"
      data-testid="attachment-detail-toggle"
      aria-expanded={detailOpen}
      onClick={() => setDetailOpen((v) => !v)}
      style={{
        flexShrink: 0,
        padding: 0,
        border: "none",
        background: "none",
        color: isUser ? "#FFFFFF" : "var(--color-primary)",
        fontSize: fontSize.xs,
        fontWeight: 500,
        cursor: "pointer",
        fontFamily: fontFamily.body,
        textDecoration: "underline",
      }}
    >
      {detailOpen ? "收起详情 ▾" : "展开详情 ▸"}
    </button>
  );

  /**
   * 附件点击目标（2026-11-20 统一）：
   *
   * - **产出物附件**（带 artifactId + taskId，且能算出 slug）→
   *   `/docs/:taskId?doc=<slug>`：与右侧附件清单**完全同一个界面**（完整文档站，
   *   带版本切换/导出/文档树，返回回会话页）；
   * - 其它（用户上传的普通文件）→ 旧通用预览页 `/docs/file?url=`（无产出物归属，
   *   只能按 URL 预览）。
   *
   * 此前所有附件都走后者：同一份文件，点消息进的是简陋预览页、点右侧清单进的是
   * 完整文档站，两套界面且简陋页没有返回链路（用户实测反馈）。
   */
  const artifactDocSlug =
    attachment.artifactId && attachment.taskId && resolveArtifactDoc
      ? resolveArtifactDoc(attachment.artifactId, attachment.taskId)
      : null;
  const legacyPreviewHref =
    `/docs/file?url=${encodeURIComponent(attachment.url)}` +
    `&name=${encodeURIComponent(attachment.name)}` +
    `&ext=${encodeURIComponent(attachment.ext)}` +
    (typeof attachment.size === "number" ? `&size=${attachment.size}` : "") +
    /**
     * 带上产出物归属：即使本页只能给出通用预览链接，`/docs/file` 拿到这两个参数
     * 会**自动重定向**到文档站对应文档（见该页 resolveDocsHref），
     * 保证「消息点附件」与「附件清单点附件」最终落到同一界面。
     */
    (attachment.artifactId && attachment.taskId
      ? `&artifactId=${encodeURIComponent(attachment.artifactId)}` +
        `&taskId=${encodeURIComponent(attachment.taskId)}`
      : "");
  /**
   * 点开目标优先级（2026-11-20）：
   * ① 产出物附件 → 文档站对应文档（与右侧附件清单**完全同一界面**）；
   * ② 普通附件但有团队 → 该团队文档站（同一套界面/返回链路）；
   * ③ 都没有 → 旧通用预览页（保持可打开，不再黑屏或 404）。
   */
  const docsPreviewHref =
    artifactDocSlug && attachment.taskId
      ? `/docs/${attachment.taskId}?doc=${encodeURIComponent(artifactDocSlug)}`
      : (fallbackDocsHref ?? legacyPreviewHref);
  const fileLink = (
    <a
      data-testid="attachment-file"
      href={isImage ? attachment.url : docsPreviewHref}
      download={isImage ? attachment.name : undefined}
      target="_blank"
      rel="noopener noreferrer"
      title={isImage ? attachment.name : `${attachment.name}（打开预览）`}
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.sm,
        padding: `${space.sm}px ${space.md}px`,
        color: isUser ? "#FFFFFF" : "var(--color-primary)",
        fontSize: fontSize.sm,
        fontWeight: 500,
        textDecoration: "none",
        wordBreak: "break-all",
        ...(embedded
          ? {
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.md,
              backgroundColor: isUser ? "rgba(255,255,255,0.12)" : neutral[50],
            }
          : {}),
      }}
    >
      {badge}
      {fullLabel}
    </a>
  );

  const summaryRow = (
    <div
      data-testid="attachment-summary"
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.sm,
        minWidth: 0,
        padding: `${space.sm}px ${space.md}px`,
      }}
    >
      {badge}
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontSize: fontSize.sm,
          fontWeight: 500,
          lineHeight: 1.4,
          color: isUser ? "#FFFFFF" : "var(--color-primary)",
          wordBreak: "break-all",
        }}
      >
        {headChars(attachment.name, ATTACHMENT_NAME_HEAD_CHARS)}
      </span>
      {typeof attachment.size === "number" && (
        <span
          style={{
            flexShrink: 0,
            fontSize: fontSize.xs,
            color: isUser ? "rgba(255,255,255,0.75)" : neutral[500],
          }}
        >
          {formatFileSize(attachment.size)}
        </span>
      )}
      {detailToggle}
    </div>
  );

  const fileBody = !collapsible
    ? fileLink
    : detailOpen
      ? (
          <div style={{ display: "flex", flexDirection: "column", gap: space.xs, minWidth: 0 }}>
            {fileLink}
            {detailToggle}
          </div>
        )
      : summaryRow;

  if (embedded) {
    if (isImage) {
      return (
        <>
          <button
            type="button"
            data-testid="attachment-image"
            aria-label={`查看大图：${attachment.name}`}
            title="点击查看大图"
            onClick={() => setZoomed(true)}
            style={{
              display: "inline-block",
              maxWidth: "100%",
              padding: 0,
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.md,
              overflow: "hidden",
              backgroundColor: neutral[50],
              cursor: "zoom-in",
            }}
          >
            <img
              src={attachment.url}
              alt={attachment.name}
              style={{
                display: "block",
                width: "auto",
                maxWidth: 320,
                maxHeight: 180,
                objectFit: "cover",
                objectPosition: "top",
                borderRadius: radius.md,
              }}
            />
          </button>
          {zoomed && (
            <div
              data-testid="attachment-lightbox"
              role="dialog"
              aria-modal="true"
              onClick={() => setZoomed(false)}
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 9999,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: space.xl,
                backgroundColor: "rgba(15,23,42,0.72)",
                backdropFilter: "blur(4px)",
                cursor: "zoom-out",
              }}
            >
              <img
                src={attachment.url}
                alt={attachment.name}
                style={{
                  display: "block",
                  maxWidth: "92vw",
                  maxHeight: "92vh",
                  width: "auto",
                  height: "auto",
                  objectFit: "contain",
                  borderRadius: radius.lg,
                  border: `1px solid rgba(255,255,255,0.18)`,
                  backgroundColor: "#FFFFFF",
                  boxShadow: shadow.lg,
                  cursor: "zoom-out",
                }}
              />
            </div>
          )}
        </>
      );
    }
    // embedded file: inline without outer card background, keeps light border inside bubble
    return fileBody;
  }
  return (
    <div
      data-testid="message-attachment"
      style={{
        marginTop: embedded ? 0 : space.sm,
        borderRadius: radius.md,
        overflow: "hidden",
        backgroundColor: isUser ? "rgba(255,255,255,0.12)" : neutral[50],
        border: isUser ? "none" : `1px solid ${neutral[200]}`,
        ...baseFont,
      }}
    >
      {isImage ? (
        <>
          <button
            type="button"
            data-testid="attachment-image"
            aria-label={`查看大图：${attachment.name}`}
            title="点击查看大图"
            onClick={() => setZoomed(true)}
            style={{
              display: "block",
              width: "100%",
              padding: 0,
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.md,
              overflow: "hidden",
              backgroundColor: neutral[50],
              cursor: "zoom-in",
            }}
          >
            <img
              src={attachment.url}
              alt={attachment.name}
              style={{
                display: "block",
                width: "100%",
                height: "auto",
                maxWidth: 320,
                maxHeight: 180,
                objectFit: "cover",
                objectPosition: "top",
                borderRadius: radius.md,
              }}
            />
          </button>
          {zoomed && (
            <div
              data-testid="attachment-lightbox"
              role="dialog"
              aria-modal="true"
              onClick={() => setZoomed(false)}
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 9999,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: space.xl,
                backgroundColor: "rgba(15,23,42,0.72)",
                backdropFilter: "blur(4px)",
                cursor: "zoom-out",
              }}
            >
              <img
                src={attachment.url}
                alt={attachment.name}
                style={{
                  display: "block",
                  maxWidth: "92vw",
                  maxHeight: "92vh",
                  width: "auto",
                  height: "auto",
                  objectFit: "contain",
                  borderRadius: radius.lg,
                  border: `1px solid rgba(255,255,255,0.18)`,
                  backgroundColor: "#FFFFFF",
                  boxShadow: shadow.lg,
                  cursor: "zoom-out",
                }}
              />
            </div>
          )}
        </>
      ) : (
        fileBody
      )}
    </div>
  );
}

/** 默认浅比较即可：attachment / isUser / 链接解析 prop 变化都会正常重渲染。 */
export const AttachmentCard = memo(AttachmentCardImpl);
AttachmentCard.displayName = "AttachmentCard";
