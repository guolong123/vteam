/**
 * 平台配置键定义（会话上下文压缩）。
 *
 * 每个键 = { 键名, 值类型, 默认值, 说明 }。服务层以本表为**白名单与校验依据**：
 * - 未知键 → 拒绝落库（不允许新增任意键，避免配置表变成杂货铺）；
 * - 值按 valueType 解析，越界/非法 → 400 拒绝；
 * - 界面展示的说明与默认值也来自本表，保证前后端单源。
 *
 * 新增一个配置项 = 在下方加一行（并在 seed 里补默认值落库，见 service 的 ensureDefaults）。
 */

/** 平台配置值类型（存库统一为字符串，服务层按类型解析）。 */
export type PlatformConfigValueType = 'number' | 'bool' | 'string';

/** 单个配置键的元信息。 */
export interface PlatformConfigSpec {
  /** 配置键（大写下划线，落库 `key` 列）。 */
  key: string;
  /** 值类型。 */
  valueType: PlatformConfigValueType;
  /** 默认值（服务层校验/回落口径）。 */
  defaultValue: string;
  /** 人可读说明（界面展示）。 */
  description: string;
  /** 数字类型的最小值（缺省 0）。 */
  minValue?: number;
}

/**
 * 会话上下文压缩（idle 压缩）的四个可调参数。
 *
 * 语义详见 docs/agent-platform/context-compaction-idle.md §8：
 * - 条件① 不活跃天数：`0` = 关闭整个特性；
 * - 条件② 上下文下限：低于该值不压（小会话不值得）；
 * - `AWAIT_MS`：等压缩落完的上限，超时放弃压缩、照常投递消息（fail-open）；
 * - `TIMEOUT_MS`：压缩本身的超时预算。
 */
export const SESSION_COMPACT_CONFIG_SPECS: readonly PlatformConfigSpec[] = [
  {
    key: 'SESSION_COMPACT_IDLE_DAYS',
    valueType: 'number',
    defaultValue: '3',
    description:
      '会话超过该天数不活跃，下一次发消息前触发上下文压缩；填 0 关闭该特性',
  },
  {
    key: 'SESSION_COMPACT_MIN_CONTEXT_TOKENS',
    valueType: 'number',
    defaultValue: '40000',
    description: '触发压缩的上下文下限（token）；低于该值的会话不压缩',
  },
  {
    key: 'SESSION_COMPACT_AWAIT_MS',
    valueType: 'number',
    defaultValue: '120000',
    description: '等待压缩完成的上限（毫秒）；超时则放弃压缩、照常投递消息',
  },
  {
    key: 'SESSION_COMPACT_TIMEOUT_MS',
    valueType: 'number',
    defaultValue: '180000',
    description: '压缩本身的超时预算（毫秒）',
  },
] as const;

/** 任务自动归档配置键（系统设置 → 任务自动归档）。 */
export const TASK_AUTO_ARCHIVE_KEYS = {
  enabled: 'TASK_AUTO_ARCHIVE_ENABLED',
  afterDays: 'TASK_AUTO_ARCHIVE_AFTER_DAYS',
} as const;

/**
 * 任务自动归档：
 * - 开关打开后，仅对 status=completed 且 completedAt 早于「当前时间 - afterDays 天」的任务执行自动归档；
 * - 计时起点为任务完成时间（completedAt，验收通过时写入），不是创建/开始时间；
 * - `afterDays` 至少 1 天，避免误配置成立即归档。
 */
export const TASK_AUTO_ARCHIVE_CONFIG_SPECS: readonly PlatformConfigSpec[] = [
  {
    key: TASK_AUTO_ARCHIVE_KEYS.enabled,
    valueType: 'bool',
    defaultValue: 'false',
    description: '任务自动归档开关：打开后，已完成任务超过设置天数自动归档',
  },
  {
    key: TASK_AUTO_ARCHIVE_KEYS.afterDays,
    valueType: 'number',
    defaultValue: '7',
    minValue: 1,
    description: '任务验收完成后超过该天数自动归档（从完成时间开始计时）',
  },
] as const;

/** 全部平台配置规格（按系统设置页展示顺序）。 */
export const ALL_PLATFORM_CONFIG_SPECS: readonly PlatformConfigSpec[] = [
  ...SESSION_COMPACT_CONFIG_SPECS,
  ...TASK_AUTO_ARCHIVE_CONFIG_SPECS,
] as const;

/** 按键取规格；未知键返回 undefined。 */
export function findPlatformConfigSpec(
  key: string,
): PlatformConfigSpec | undefined {
  return ALL_PLATFORM_CONFIG_SPECS.find((s) => s.key === key);
}
