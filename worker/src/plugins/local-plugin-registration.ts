/**
 * 独立模式（WORKER_STANDALONE）插件直接注册：外部系统经执行端点提交期望插件集合，
 * worker 不拉控制面、直接安装/卸载/热重载并回报状态。
 *
 * 语义与 `/config/*` 其余类别一致：**声明式替换**——本次请求即完整集合，
 * 传空数组清空全部受管插件；安装与配置生效由 PluginSynchronizer 内部完成，
 * 响应 `restart: 'not-required'`（不需要再调 `/config/restart`）。
 *
 * 文件插件不支持 server 下载地址（避免 SSRF/跨租户），必须由调用方以 base64 带入字节；
 * SHA-256 缺省按字节计算，若显式给出则参与校验，不一致直接拒绝整批。
 */

import { PluginSynchronizer } from './plugin-sync';
import { sha256Hex, validatePluginFile } from './plugin-file';
import {
  PLUGIN_FILE_SIZE_LIMIT,
  PluginDefinition,
  PluginListResponse,
  PluginStatusEntry,
  PluginSyncResult,
  parsePluginListResponse,
} from './plugin-types';

/** 请求体校验错误（exec-server 映射为 HTTP 400）。 */
export class LocalPluginRegistrationError extends Error {}

/** 同步失败（exec-server 映射为 HTTP 502，并回带 statuses 便于排查）。 */
export class LocalPluginSyncError extends Error {
  constructor(
    message: string,
    readonly result: PluginSyncResult,
  ) {
    super(message);
  }
}

export interface LocalPluginRegistration {
  items: PluginDefinition[];
  fileBytes: Map<string, Buffer>;
}

export interface LocalPluginRegistrationResult {
  written: { plugins: string[] };
  restart: 'not-required';
  sync: PluginSyncResult;
}

/** 规范 base64：仅标准字母表 + 合法填充，长度 4 的倍数。 */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64Strict(value: unknown, label: string): Buffer {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !BASE64_RE.test(value)
  ) {
    throw new LocalPluginRegistrationError(`${label} 必须是非空合法 base64`);
  }
  const buffer = Buffer.from(value, 'base64');
  // 拒绝非规范编码（多余填充 / 非规范尾部比特），避免同一文件出现多个指纹。
  if (buffer.toString('base64') !== value) {
    throw new LocalPluginRegistrationError(`${label} 不是规范 base64`);
  }
  if (buffer.length === 0 || buffer.length > PLUGIN_FILE_SIZE_LIMIT) {
    throw new LocalPluginRegistrationError(
      `${label} 解码后大小必须为 1..${PLUGIN_FILE_SIZE_LIMIT} 字节`,
    );
  }
  return buffer;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new LocalPluginRegistrationError(`${label} 必须为非空字符串`);
  }
  return value;
}

/**
 * 解析并整批校验请求体。先用既有严格解析器复用 server 侧契约（id 安全、来源、
 * options、重复 id 等），再单独处理只属于本地注册的文件字节。
 */
export function parseLocalPluginRegistration(
  body: unknown,
  workerId: string,
): LocalPluginRegistration {
  const rawPlugins = (body as Record<string, unknown> | null)?.plugins;
  if (!Array.isArray(rawPlugins)) {
    throw new LocalPluginRegistrationError('缺少数组字段 plugins');
  }
  if (rawPlugins.length > 500) {
    throw new LocalPluginRegistrationError('plugins 不得超过 500 项');
  }

  const items: Record<string, unknown>[] = [];
  const fileBytes = new Map<string, Buffer>();
  const ids = new Set<string>();

  rawPlugins.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new LocalPluginRegistrationError(`plugins[${index}] 必须是对象`);
    }
    const rec = entry as Record<string, unknown>;
    const id = requireString(rec.id, `plugins[${index}].id`);
    if (ids.has(id)) {
      throw new LocalPluginRegistrationError(`plugins 包含重复 id: ${id}`);
    }
    ids.add(id);

    // 本地注册不接受 server 下载地址：文件字节必须随请求带来，杜绝 SSRF/跨租户读取。
    if (
      rec.fileDownloadPath !== undefined &&
      rec.fileDownloadPath !== null &&
      rec.fileDownloadPath !== ''
    ) {
      throw new LocalPluginRegistrationError(
        `plugins[${index}].fileDownloadPath 不允许在本地注册中使用（请用 fileContentBase64）`,
      );
    }

    const sourceType = rec.sourceType;
    const item: Record<string, unknown> = {
      id,
      name:
        typeof rec.name === 'string' && rec.name.trim() !== ''
          ? rec.name
          : id,
      description: typeof rec.description === 'string' ? rec.description : null,
      sourceType,
      sourceSpec: sourceType === 'file' ? null : rec.sourceSpec,
      options: rec.options ?? {},
      enabled: rec.enabled === undefined ? true : rec.enabled,
    };

    if (sourceType === 'file') {
      item.fileName = requireString(
        rec.fileName,
        `plugins[${index}].fileName`,
      );
      const buffer = decodeBase64Strict(
        rec.fileContentBase64,
        `plugins[${index}].fileContentBase64`,
      );
      // 缺省由字节计算；显式给出则参与校验（validatePluginFile 比对大小与校验和）。
      item.fileSize = rec.fileSize ?? buffer.length;
      item.fileChecksum = rec.fileChecksum ?? sha256Hex(buffer);
      item.updatedAt = new Date().toISOString();
      try {
        validatePluginFile(item as unknown as PluginDefinition, buffer);
      } catch (err) {
        throw new LocalPluginRegistrationError(
          `plugins[${index}]: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      fileBytes.set(id, buffer);
    } else if (
      rec.fileContentBase64 !== undefined ||
      rec.fileName !== undefined ||
      rec.fileSize !== undefined ||
      rec.fileChecksum !== undefined
    ) {
      throw new LocalPluginRegistrationError(
        `plugins[${index}] 非文件来源不得携带文件内容字段`,
      );
    }

    items.push(item);
  });

  // 复用协议解析器做最终校验；它同时保证 workerId/items 形态符合同步器契约。
  let parsed: PluginListResponse;
  try {
    parsed = parsePluginListResponse({ workerId, items });
  } catch (err) {
    throw new LocalPluginRegistrationError(
      err instanceof Error ? err.message : String(err),
    );
  }
  return { items: parsed.items, fileBytes };
}

export interface LocalPluginRegistrarOptions {
  pluginSync: PluginSynchronizer;
  workerId: string;
  logger?: { info?(message: string): void; warn?(message: string): void };
}

/** 独立模式插件直接注册的执行器。 */
export class LocalPluginRegistrar {
  private readonly pluginSync: PluginSynchronizer;
  private readonly workerId: string;
  private readonly logger?: LocalPluginRegistrarOptions['logger'];

  constructor(options: LocalPluginRegistrarOptions) {
    this.pluginSync = options.pluginSync;
    this.workerId = options.workerId;
    this.logger = options.logger;
  }

  async apply(body: unknown): Promise<LocalPluginRegistrationResult> {
    const { items, fileBytes } = parseLocalPluginRegistration(
      body,
      this.workerId,
    );
    const snapshot: PluginListResponse = { workerId: this.workerId, items };
    const sync = await this.pluginSync.sync(
      { authoritative: true, reload: true, reason: '独立模式插件直接注册' },
      { snapshot, fileBytes },
    );
    this.logger?.info?.(
      `[exec] /config/plugins -> ${items.length} 项（ok=${sync.ok}）`,
    );
    if (!sync.ok) {
      throw new LocalPluginSyncError(
        sync.error ?? '插件同步未全部成功，请检查 statuses',
        sync,
      );
    }
    return {
      written: { plugins: items.map((item) => item.id) },
      restart: 'not-required',
      sync,
    };
  }

  status(): PluginStatusEntry[] {
    return this.pluginSync.statusSnapshot();
  }
}
