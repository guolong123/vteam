/** Worker 侧 OpenCode 插件同步契约（与 server plugins DTO 双写，不 import server）。 */

export const PLUGIN_SOURCE_TYPES = ['file', 'npm', 'git'] as const;
export type PluginSourceType = (typeof PLUGIN_SOURCE_TYPES)[number];

export const PLUGIN_STATUSES = [
  'pending',
  'installing',
  'active',
  'failed',
  'disabled',
  'removing',
] as const;
export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

export const PLUGIN_FILE_SIZE_LIMIT = 20 * 1024 * 1024;
export const PLUGIN_FILE_EXTENSIONS = ['ts', 'js', 'zip'] as const;

/** GET /api/v1/worker/plugins 的单条记录。 */
export interface PluginDefinition {
  id: string;
  name: string;
  description?: string | null;
  sourceType: PluginSourceType;
  sourceSpec: string | null;
  options: Record<string, unknown> | null;
  enabled: boolean;
  fileName?: string | null;
  fileSize?: number | null;
  fileChecksum?: string | null;
  updatedAt?: string | null;
  fileDownloadPath?: string | null;
}

export interface PluginListResponse {
  workerId: string;
  items: PluginDefinition[];
}

/** 心跳 pluginStatus 条目。 */
export interface PluginStatusEntry {
  pluginId: string;
  status: PluginStatus;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  error?: string;
}

export interface PluginCommandPayload {
  pluginId: string;
}

/**
 * 受管条目的精确指纹。manifest 不保存 options 明文，只用哈希识别曾由本同步器
 * 写入的对象；删除时按「package + optionsHash」匹配，绝不按包名猜测。
 */
export interface ConfiguredPluginEntry {
  package: string;
  optionsHash: string;
}

export type PluginFailurePhase =
  'fetch' | 'install' | 'configure' | 'reload' | 'command';

/** 独立 manifest 的单插件记录。 */
export interface PluginManifestEntry {
  pluginId: string;
  name?: string;
  sourceType: PluginSourceType;
  /** server 已禁止 URL 内嵌凭据；此处只保存非密 sourceSpec。 */
  sourceSpec: string | null;
  sourceHash: string;
  optionsHash: string;
  configuredEntry?: ConfiguredPluginEntry;
  installedPath?: string;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  status: PluginStatus;
  error?: string;
  failurePhase?: PluginFailurePhase;
  cliInstalled?: boolean;
  fileName?: string;
  fileSize?: number;
  fileChecksum?: string;
  updatedAt: string;
}

export interface PluginManifest {
  version: 1;
  /** 任一次同步失败即置 true；下次 reload-config 必须重试。 */
  dirty: boolean;
  plugins: Record<string, PluginManifestEntry>;
}

export interface PluginSyncOptions {
  /** false = 注册前尝试安装，禁止依据可能属于其它租户的快照做删除对账。 */
  authoritative?: boolean;
  /** 是否通过 ConfigReloader 让已落盘配置生效；默认 true。 */
  reload?: boolean;
  reason?: string;
}

export interface PluginSyncResult {
  ok: boolean;
  changed: boolean;
  authoritative: boolean;
  reloaded?: 'reloaded' | 'deferred' | 'failed' | 'unverified';
  error?: string;
  statuses: PluginStatusEntry[];
}

export interface PluginCommandResult {
  ok: boolean;
  pluginId: string;
  status?: PluginStatusEntry;
  error?: string;
}

/** 稳定的 JSON 哈希输入：对象键排序，数组顺序保留。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function emptyPluginManifest(): PluginManifest {
  return { version: 1, dirty: false, plugins: {} };
}

export function isPluginSourceType(value: unknown): value is PluginSourceType {
  return (
    typeof value === 'string' &&
    (PLUGIN_SOURCE_TYPES as readonly string[]).includes(value)
  );
}

export function isPluginStatus(value: unknown): value is PluginStatus {
  return (
    typeof value === 'string' &&
    (PLUGIN_STATUSES as readonly string[]).includes(value)
  );
}

/** 插件 id 会参与目录名/manifest key，必须拒绝路径穿越与分隔符。 */
export function assertSafePluginId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
  ) {
    throw new Error('插件 id 非法（仅允许字母、数字、_、-，且最长 128 字符）');
  }
}

/** 服务端响应做运行时校验；非法记录整批拒绝，避免半份快照误删受管插件。 */
export function parsePluginListResponse(value: unknown): PluginListResponse {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('插件配置响应必须是对象');
  }
  const raw = value as { workerId?: unknown; items?: unknown };
  if (typeof raw.workerId !== 'string' || raw.workerId.trim() === '') {
    throw new Error('插件配置响应缺少 workerId');
  }
  if (!Array.isArray(raw.items) || raw.items.length > 500) {
    throw new Error('插件配置响应 items 必须是数组且不超过 500 条');
  }
  const ids = new Set<string>();
  const items = raw.items.map((item, index): PluginDefinition => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`插件配置第 ${index} 项必须是对象`);
    }
    const row = item as Record<string, unknown>;
    assertSafePluginId(row.id);
    if (ids.has(row.id)) throw new Error(`插件配置包含重复 id: ${row.id}`);
    ids.add(row.id);
    if (!isPluginSourceType(row.sourceType)) {
      throw new Error(`插件 ${row.id} sourceType 非法`);
    }
    if (typeof row.name !== 'string' || row.name.trim() === '') {
      throw new Error(`插件 ${row.id} name 非法`);
    }
    if (
      row.sourceType !== 'file' &&
      (typeof row.sourceSpec !== 'string' || row.sourceSpec.trim() === '')
    ) {
      throw new Error(`插件 ${row.id} 缺少 sourceSpec`);
    }
    if (
      row.sourceType === 'file' &&
      row.sourceSpec !== undefined &&
      row.sourceSpec !== null &&
      row.sourceSpec !== ''
    ) {
      throw new Error(`插件 ${row.id} 文件来源不得携带 sourceSpec`);
    }
    if (
      row.options !== undefined &&
      row.options !== null &&
      (typeof row.options !== 'object' || Array.isArray(row.options))
    ) {
      throw new Error(`插件 ${row.id} options 必须是对象`);
    }
    if (typeof row.enabled !== 'boolean') {
      throw new Error(`插件 ${row.id} enabled 必须是布尔值`);
    }
    return {
      id: row.id,
      name: row.name,
      description: typeof row.description === 'string' ? row.description : null,
      sourceType: row.sourceType,
      sourceSpec:
        typeof row.sourceSpec === 'string' ? row.sourceSpec.trim() : null,
      options:
        (row.options as Record<string, unknown> | null | undefined) ?? {},
      enabled: row.enabled,
      fileName: typeof row.fileName === 'string' ? row.fileName : null,
      fileSize: typeof row.fileSize === 'number' ? row.fileSize : null,
      fileChecksum:
        typeof row.fileChecksum === 'string' ? row.fileChecksum : null,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
      fileDownloadPath:
        typeof row.fileDownloadPath === 'string' ? row.fileDownloadPath : null,
    };
  });
  return { workerId: raw.workerId, items };
}

/** 状态快照只输出协议允许的字段，并限制 error 长度。 */
export function toPluginStatusEntry(
  entry: PluginManifestEntry,
): PluginStatusEntry {
  return {
    pluginId: entry.pluginId,
    status: entry.status,
    ...(entry.installedVersion
      ? { installedVersion: entry.installedVersion.slice(0, 128) }
      : {}),
    ...(entry.latestVersion
      ? { latestVersion: entry.latestVersion.slice(0, 128) }
      : {}),
    ...(entry.updateAvailable !== undefined
      ? { updateAvailable: entry.updateAvailable }
      : {}),
    ...(entry.error ? { error: entry.error.slice(0, 2000) } : {}),
  };
}
