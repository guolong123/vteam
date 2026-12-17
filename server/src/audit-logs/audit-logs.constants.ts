/**
 * 平台审计日志常量（通用留痕；错误审计与后续用户操作共用）。
 *
 * 扩展约定：
 * - `action` 用点号命名：`<域>.<对象>.<行为>`，如 `worker.model.first_token_slow`、
 *   `watchdog.silent_session`、未来的 `user.role.update` / `auth.login.failed`。
 * - `category` 归属大类，供页面 Tab/筛选；新增类别直接沿用字符串常量即可。
 * - `metadata` 为 JSON 扩展位，可任意携带结构化上下文（禁止写入密钥/令牌明文）。
 */

export const AUDIT_LOG_ID_PREFIX = 'aud';

export const AUDIT_LOG_CATEGORIES = {
  /** worker / opencode 模型调用错误审计（仅记录不中止） */
  WORKER_ERROR: 'worker_error',
  /** server 侧会话看门狗（静默/空闲）审计 */
  SESSION_WATCHDOG: 'session_watchdog',
  /** 后续用户操作统一归入此大类 */
  USER_OPERATION: 'user_operation',
  /** 安全/鉴权类操作 */
  SECURITY: 'security',
  /** 其他平台/系统内部动作 */
  SYSTEM: 'system',
} as const;

export const AUDIT_LOG_CATEGORY_LABELS: Record<string, string> = {
  [AUDIT_LOG_CATEGORIES.WORKER_ERROR]: '模型错误',
  [AUDIT_LOG_CATEGORIES.SESSION_WATCHDOG]: '会话看门狗',
  [AUDIT_LOG_CATEGORIES.USER_OPERATION]: '用户操作',
  [AUDIT_LOG_CATEGORIES.SECURITY]: '安全事件',
  [AUDIT_LOG_CATEGORIES.SYSTEM]: '系统事件',
};

export const AUDIT_LOG_SEVERITIES = [
  'info',
  'warning',
  'error',
  'critical',
] as const;
export type AuditLogSeverity = (typeof AUDIT_LOG_SEVERITIES)[number];

export const AUDIT_LOG_ACTOR_TYPES = [
  'user',
  'agent',
  'worker',
  'system',
] as const;
export type AuditLogActorType = (typeof AUDIT_LOG_ACTOR_TYPES)[number];

export const AUDIT_LOG_ACTOR_LABELS: Record<string, string> = {
  user: '用户',
  agent: 'Agent',
  worker: 'Worker',
  system: '系统',
};

/** 当前已接入的审计动作（后续新增动作只需加常量并在调用点使用）。 */
export const AUDIT_LOG_ACTIONS = {
  WORKER_MODEL_FIRST_TOKEN_SLOW: 'worker.model.first_token_slow',
  WORKER_MODEL_TOTAL_TIMEOUT: 'worker.model.total_timeout',
  WORKER_MODEL_INFO_ERROR: 'worker.model.info_error',
  WORKER_MODEL_SERVE_ERROR: 'worker.model.serve_error',
  WATCHDOG_SILENT_SESSION: 'watchdog.silent_session',
  WATCHDOG_IDLE_TIMEOUT: 'watchdog.idle_timeout',
} as const;

export const AUDIT_LOG_ERRORS = {
  NOT_FOUND: 'AUDIT_LOG_NOT_FOUND',
  FIELD_INVALID: 'AUDIT_LOG_FIELD_INVALID',
} as const;

/** 字段长度上限（与服务端 DDL 对齐，写入前截断防 DB 报错）。 */
export const AUDIT_LOG_FIELD_LIMITS = {
  actorType: 24,
  actorId: 191,
  action: 128,
  category: 32,
  severity: 16,
  target: 255,
  summary: 1024,
} as const;
