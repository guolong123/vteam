/**
 * 会话迁移开关与常量（T6）。
 *
 * 灰度口径：环境变量 `SESSION_MIGRATION_ENABLED` 精确等于 `true`（忽略首尾空白与大小写）
 * 才启用；其他值/未设置一律关闭（升级/回滚默认行为不变）。
 */
export function isSessionMigrationEnabled(): boolean {
  return process.env.SESSION_MIGRATION_ENABLED?.trim().toLowerCase() === 'true';
}

/** 迁移会话锁 TTL（ms）：超过该时长的 migrationLockedAt 视为陈旧锁，可被重新抢占。 */
export const MIGRATION_LOCK_TTL_MS = 180_000;

/** 单次 export/import HTTP 超时（ms），与 WorkerClient 的 120s 对齐。 */
export const EXPORT_TIMEOUT_MS = 120_000;
