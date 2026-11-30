/** OpenCode 插件来源。 */
export const PLUGIN_SOURCE_TYPES = ['file', 'npm', 'git'] as const;
export type PluginSourceType = (typeof PLUGIN_SOURCE_TYPES)[number];

/** Worker 侧安装/运行状态。 */
export const PLUGIN_STATUSES = [
  'pending',
  'installing',
  'active',
  'failed',
  'disabled',
  'removing',
] as const;
export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

/** 插件文件上传上限，沿用平台统一 20MB。 */
export const PLUGIN_FILE_SIZE_LIMIT = 20 * 1024 * 1024;
export const PLUGIN_FILE_EXTENSIONS = ['ts', 'js', 'zip'] as const;

export const PLUGIN_ERRORS = {
  PLUGIN_NOT_FOUND: 'PLUGIN_NOT_FOUND',
  PLUGIN_NAME_EXISTS: 'PLUGIN_NAME_EXISTS',
  PLUGIN_SOURCE_INVALID: 'PLUGIN_SOURCE_INVALID',
  PLUGIN_FILE_INVALID: 'PLUGIN_FILE_INVALID',
  PLUGIN_FILE_NOT_FOUND: 'PLUGIN_FILE_NOT_FOUND',
  PLUGIN_WORKER_NOT_FOUND: 'PLUGIN_WORKER_NOT_FOUND',
  PLUGIN_OPERATION_UNSUPPORTED: 'PLUGIN_OPERATION_UNSUPPORTED',
} as const;

export type PluginErrorCode =
  (typeof PLUGIN_ERRORS)[keyof typeof PLUGIN_ERRORS];
