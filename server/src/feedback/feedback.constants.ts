import { createHash } from 'node:crypto';

/**
 * 平台反馈域常量（category/severity/status 枚举 + 错误码 + 去重键）。
 *
 * 字符串枚举 + 应用层常量（双库兼容：不声明 Prisma enum，对齐 schema.prisma
 * 「字符串枚举 + Json 列」约定与 memory.constants.ts 同风格）。
 *
 * 定位：**平台级反馈池**——Agent 对平台机制/平台工具/外部工具的问题反馈，
 * 不归属任何工作区/团队/任务；管理员在 /system/feedback 审核。
 * 与既有通道的边界（platform-feedback 内置技能同步强调）：
 * - 任务内协作问题（缺陷/需求/优化）→ issue 域（vteam_issue）；
 * - 可复用经验（howto/pitfall/constraint）→ 记忆域（vteam_memory(action:"save")）；
 * - 对平台本身的吐槽 → 本域（vteam_feedback_report）。
 */

/** 反馈类别。 */
export const FEEDBACK_CATEGORIES = {
  /** 平台机制（派发/回执/门禁/评审轮次/记忆注入等平台运行规则） */
  platform_mechanism: 'platform_mechanism',
  /** 平台工具（vteam MCP 工具/内置工具的行为、schema、报错） */
  platform_tool: 'platform_tool',
  /** 外部工具（第三方 MCP server、CLI、外部服务） */
  external_tool: 'external_tool',
  /** 模型行为（模型自身问题，非工具/机制） */
  model: 'model',
  other: 'other',
} as const;

export type FeedbackCategory =
  (typeof FEEDBACK_CATEGORIES)[keyof typeof FEEDBACK_CATEGORIES];

/** 严重度。 */
export const FEEDBACK_SEVERITIES = {
  /** 无法继续（任务被卡死） */
  blocker: 'blocker',
  /** 严重误导/大量绕路 */
  major: 'major',
  /** 不便但有 workaround（缺省） */
  minor: 'minor',
  /** 改进建议 */
  suggestion: 'suggestion',
} as const;

export type FeedbackSeverity =
  (typeof FEEDBACK_SEVERITIES)[keyof typeof FEEDBACK_SEVERITIES];

/** 反馈状态。 */
export const FEEDBACK_STATUSES = {
  /** 新上报（缺省） */
  new: 'new',
  /** 管理员已查看（未决定） */
  triaged: 'triaged',
  /** 已接受（需要修复/改进） */
  accepted: 'accepted',
  /** 不处理（拒绝，reviewNote 说明理由） */
  rejected: 'rejected',
  /** 重复（挂 duplicateOf 指向原始反馈） */
  duplicate: 'duplicate',
  /** 已修复 */
  fixed: 'fixed',
} as const;

export type FeedbackStatus =
  (typeof FEEDBACK_STATUSES)[keyof typeof FEEDBACK_STATUSES];

/**
 * 状态机（管理员审核流转；对齐 issue 状态机的显式迁移表风格）：
 * - new 是入口；fixed/rejected/duplicate 均可 reopen 回 new（修复后复发/误判）；
 * - duplicate 必须同时给 duplicateOf（原始反馈 id），否则 400。
 * 未列出的迁移 → 409 FEEDBACK_TRANSITION_INVALID。
 */
export const FEEDBACK_TRANSITIONS: Record<
  FeedbackStatus,
  readonly FeedbackStatus[]
> = {
  [FEEDBACK_STATUSES.new]: ['triaged', 'accepted', 'rejected', 'duplicate'],
  [FEEDBACK_STATUSES.triaged]: ['accepted', 'rejected', 'duplicate', 'fixed'],
  [FEEDBACK_STATUSES.accepted]: ['fixed', 'rejected'],
  [FEEDBACK_STATUSES.rejected]: ['new', 'duplicate'],
  [FEEDBACK_STATUSES.duplicate]: ['new'],
  [FEEDBACK_STATUSES.fixed]: ['new'],
};

/**
 * 去重「活跃期」状态集：同 dedupeKey 且状态在活跃期内的既有行视为重复上报
 * （返回既有行不新建）；fixed/rejected/duplicate 之后再报 = 新问题/回归，正常新建。
 */
export const FEEDBACK_DEDUPE_ACTIVE_STATUSES: readonly FeedbackStatus[] = [
  FEEDBACK_STATUSES.new,
  FEEDBACK_STATUSES.triaged,
  FEEDBACK_STATUSES.accepted,
];

/**
 * 平台反馈域错误码常量（对齐 MEMORY_ERRORS/SKILL_ERRORS 命名约定：
 * 大写 SNAKE，随异常响应的 code 字段返回）。
 *
 * - 目标反馈不存在（含已软删）→ 404 FEEDBACK_NOT_FOUND
 * - 非法 category/severity/status 入参 → 400 FEEDBACK_FIELD_INVALID
 * - 非法状态流转 → 409 FEEDBACK_TRANSITION_INVALID
 * - status=duplicate 但未给 duplicateOf / duplicateOf 指向不存在 → 400 FEEDBACK_DUPLICATE_REF_INVALID
 * - PATCH 未携带任何可更新字段 → 400 FEEDBACK_UPDATE_EMPTY
 */
export const FEEDBACK_ERRORS = {
  FEEDBACK_NOT_FOUND: 'FEEDBACK_NOT_FOUND',
  FEEDBACK_FIELD_INVALID: 'FEEDBACK_FIELD_INVALID',
  FEEDBACK_TRANSITION_INVALID: 'FEEDBACK_TRANSITION_INVALID',
  FEEDBACK_DUPLICATE_REF_INVALID: 'FEEDBACK_DUPLICATE_REF_INVALID',
  FEEDBACK_UPDATE_EMPTY: 'FEEDBACK_UPDATE_EMPTY',
} as const;

export type FeedbackErrorCode =
  (typeof FEEDBACK_ERRORS)[keyof typeof FEEDBACK_ERRORS];

/** feedback_report 返回态。 */
export type FeedbackReportStatus = 'created' | 'duplicate';

/**
 * 标题归一化（去重键输入）：小写 + 折叠连续空白 + 去首尾空白与尾部标点。
 * 只吸收「大小写/空白/标点」级别的表述差异；语义相近但措辞不同的合并
 * 靠上报前先 vteam_feedback_list 查重（技能纪律），不做语义去重。
 */
export function normalizeFeedbackTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。！!..，,；;：:]+$/, '')
    .trim();
}

/**
 * 精确去重键：sha256(category|target|归一化 title)，与 feedbacks.dedupe_key 列对应。
 * report 前按同键 + 活跃期状态查命中即返 duplicate（check-then-insert 竞态接受，
 * 不建唯一键——对齐 memory contentHash 的竞态口径）。
 */
export function computeFeedbackDedupeKey(
  category: string,
  target: string | null | undefined,
  title: string,
): string {
  const normalized = `${category}|${(target ?? '').trim()}|${normalizeFeedbackTitle(title)}`;
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}
