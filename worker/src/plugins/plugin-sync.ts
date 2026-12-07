/** OpenCode 插件同步编排：单飞串行、幂等对账、状态证据与 dirty 重试。 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { OpencodeIsolationScope } from '../config';
import { WORKER_TOKEN_HEADER } from '../client/registry-client';
import {
  ConfigReloadOutcome,
  ConfigReloadResult,
  ConfigVerification,
  ConfigVerifier,
} from '../reload/config-reloader';
import {
  PluginCliAction,
  PluginCliResult,
  assertCliTarget,
  extractVersionFromOutput,
  runPluginCli,
} from './plugin-cli';
import {
  atomicWriteText,
  configuredEntryFor,
  hashPluginOptions,
  readTextIfExists,
  reconcilePluginConfig,
  resolveGlobalConfigPath,
  verifyPluginConfig,
} from './plugin-config';
import {
  installFilePlugin,
  readBoundedResponseBuffer,
  removeManagedFilePlugin,
} from './plugin-file';
import { PluginManifestStore } from './plugin-manifest';
import {
  PLUGIN_FILE_SIZE_LIMIT,
  PluginCommandResult,
  PluginDefinition,
  PluginListResponse,
  PluginManifestEntry,
  PluginStatusEntry,
  PluginSyncOptions,
  PluginSyncResult,
  parsePluginListResponse,
} from './plugin-types';

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_PLUGIN_LOG_SETTLE_MS = 1500;
const PLUGIN_LOG_POLL_MS = 250;

export interface PluginSyncDependencies {
  serverUrl: string;
  workerToken: string;
  workerId: string;
  workDir: string;
  isolationScope: OpencodeIsolationScope;
  command?: string;
  fetchImpl?: typeof fetch;
  logger?: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
  /** 复用现有 ConfigReloader；不注入时绝不自建/重启 serve。 */
  reloadConfig?: (
    reason: string,
    verify?: () => Promise<ConfigVerification>,
  ) => Promise<ConfigReloadResult>;
  serveEndpoint?: () =>
    { baseUrl: string; password: string | null } | undefined;
  /** 返回最近 serve 日志（环形缓冲 + 文件尾部均可）。 */
  recentLogs?: () => string[];
  /** 测试注入点。 */
  runCli?: (
    action: PluginCliAction,
    target: string,
    options: Parameters<typeof runPluginCli>[2],
  ) => Promise<PluginCliResult>;
  installFile?: typeof installFilePlugin;
  manifestStore?: PluginManifestStore;
  httpTimeoutMs?: number;
  settleMs?: number;
}

/**
 * 直接注册（独立模式）用的同步入参覆盖：
 * - snapshot：不经 server 拉取的期望集合；
 * - fileBytes：文件插件的本地字节（键为插件 id），替代 HTTP 下载。
 */
export interface PluginSyncOverride {
  snapshot?: PluginListResponse;
  fileBytes?: Map<string, Buffer>;
}

export class PluginSynchronizer {
  private readonly deps: PluginSyncDependencies;
  private readonly manifest: PluginManifestStore;
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: PluginSyncDependencies) {
    this.deps = deps;
    this.manifest = deps.manifestStore ?? new PluginManifestStore(deps.workDir);
  }

  /** 多次调用严格串行；前一个失败不会毒化队列。 */
  sync(
    options: PluginSyncOptions = {},
    override?: PluginSyncOverride,
  ): Promise<PluginSyncResult> {
    return this.enqueue(() => this.doSync(options, override));
  }

  check(pluginId: string): Promise<PluginCommandResult> {
    return this.enqueue(() => this.doCommand('check', pluginId));
  }

  update(pluginId: string): Promise<PluginCommandResult> {
    return this.enqueue(() => this.doCommand('update', pluginId));
  }

  statusSnapshot(): PluginStatusEntry[] {
    try {
      return this.manifest.statusSnapshot();
    } catch (err) {
      this.deps.logger?.warn(
        `[plugin-sync] 读取状态快照失败: ${(err as Error).message}`,
      );
      return [];
    }
  }

  /** serve 进程更换后旧 active 证据作废；只改状态，不改配置/安装物。 */
  invalidateActiveForReload(reason: string): Promise<void> {
    return this.enqueue(async () => {
      try {
        const state = this.manifest.read();
        let changed = false;
        for (const entry of Object.values(state.plugins)) {
          if (entry.status !== 'active') continue;
          this.manifest.upsert({
            ...entry,
            status: 'pending',
            failurePhase: 'reload',
            error: `${reason}：等待新的 loading plugin 日志证据`,
            updatedAt: new Date().toISOString(),
          });
          changed = true;
        }
        if (changed) this.manifest.markDirty(true);
      } catch (err) {
        this.deps.logger?.warn(
          `[plugin-sync] 作废 active 状态失败: ${errorMessage(err)}`,
        );
      }
    });
  }

  /**
   * 为“资源 + 插件”的合并热重载创建确认器。调用方必须在 POST reload 前创建它，
   * 以便截取 reload 前日志基线；未变化的 active 插件不参与确认/降级。
   */
  createReloadVerifier(reason: string): ConfigVerifier | undefined {
    const endpoint = this.deps.serveEndpoint?.();
    if (!endpoint?.baseUrl || !this.deps.reloadConfig) return undefined;
    let pending: PluginManifestEntry[];
    try {
      pending = Object.values(this.manifest.read().plugins).filter(
        (entry) => entry.status === 'pending' && entry.configuredEntry,
      );
    } catch (err) {
      this.deps.logger?.warn(
        `[plugin-sync] 创建重载确认器失败: ${errorMessage(err)}`,
      );
      return undefined;
    }
    const beforeLogs = [...(this.deps.recentLogs?.() ?? [])];
    return async () => {
      if (pending.length === 0) {
        return {
          ok: true,
          detail: `${reason}：无 pending 插件需要 loading 日志确认`,
        };
      }
      const details: string[] = [];
      for (const entry of pending) {
        const filePath =
          entry.sourceType === 'file'
            ? path.join(this.deps.workDir, 'opencode.json')
            : this.globalConfigPath();
        const local = verifyPluginConfig(
          filePath,
          entry.configuredEntry!,
          undefined,
          true,
        );
        details.push(local.detail);
        if (!local.ok) {
          this.manifest.upsert({
            ...entry,
            status: 'failed',
            failurePhase: 'configure',
            error: local.detail,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      const api = await this.queryPluginApi(endpoint, this.deps.workDir);
      details.push(api.detail);
      await this.settlePendingPluginLogs(pending, beforeLogs, reason);
      this.refreshDirtyFromStatuses();
      // 插件日志缺失只保留 pending/dirty，不触发现有资源热重载的“重启兜底”。
      return { ok: true, detail: details.join('；') };
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async doSync(
    options: PluginSyncOptions,
    override?: PluginSyncOverride,
  ): Promise<PluginSyncResult> {
    const authoritative = options.authoritative ?? true;
    let changed = false;
    try {
      // 独立模式直接注册时由调用方提供快照；注册模式始终以 server 为事实源。
      const snapshot = override?.snapshot ?? (await this.fetchSnapshot());
      const state = this.manifest.read();
      const desired = new Map(snapshot.items.map((item) => [item.id, item]));

      for (const plugin of snapshot.items) {
        try {
          changed =
            (await this.syncOne(
              plugin,
              state.plugins[plugin.id],
              authoritative,
              override?.fileBytes,
            )) || changed;
        } catch (err) {
          this.recordFailure(plugin.id, 'install', err);
          this.deps.logger?.warn(
            `[plugin-sync] 插件 ${plugin.id} 同步失败: ${errorMessage(err)}`,
          );
        }
      }

      if (authoritative) {
        for (const [pluginId, previous] of Object.entries(
          this.manifest.read().plugins,
        )) {
          if (desired.has(pluginId)) continue;
          try {
            changed = (await this.removeOne(previous)) || changed;
          } catch (err) {
            this.recordFailure(pluginId, 'install', err);
            this.deps.logger?.warn(
              `[plugin-sync] 受管插件 ${pluginId} 删除失败: ${errorMessage(err)}`,
            );
          }
        }
      }

      const latest = this.manifest.read();
      const needsReload =
        changed || latest.dirty || this.hasPendingEnabled(latest);
      let reloadOutcome: ConfigReloadOutcome | undefined;
      if (options.reload !== false && needsReload) {
        reloadOutcome = await this.reloadAndVerify(
          options.reason ?? (authoritative ? '插件配置对账' : '插件启动前安装'),
          latest,
          changed,
        );
      }

      const failures = Object.values(this.manifest.read().plugins).filter(
        (entry) => entry.status === 'failed',
      );
      const pending = Object.values(this.manifest.read().plugins).filter(
        (entry) => entry.status === 'pending',
      );
      const ok = failures.length === 0 && pending.length === 0;
      this.manifest.markDirty(!ok);
      return {
        ok,
        changed,
        authoritative,
        ...(reloadOutcome ? { reloaded: reloadOutcome } : {}),
        statuses: this.statusSnapshot(),
      };
    } catch (err) {
      try {
        this.manifest.markDirty(true);
      } catch {
        /* 坏 manifest 无法安全修复 */
      }
      const message = errorMessage(err);
      this.deps.logger?.warn(
        `[plugin-sync] 同步失败（保留受管配置，等待 reload-config 重试）: ${message}`,
      );
      return {
        ok: false,
        changed,
        authoritative,
        error: message,
        statuses: this.statusSnapshot(),
      };
    }
  }

  private async syncOne(
    plugin: PluginDefinition,
    previous: PluginManifestEntry | undefined,
    authoritative: boolean,
    fileBytes?: Map<string, Buffer>,
  ): Promise<boolean> {
    if (plugin.sourceType !== 'file') assertCliTarget(plugin.sourceSpec!);
    const sourceHash = this.sourceHash(plugin);
    const optionsHash = hashPluginOptions(plugin.options);
    const desiredEntry = configuredEntryFor(plugin);
    const now = new Date().toISOString();

    if (!plugin.enabled) {
      let changed = false;
      if (previous?.configuredEntry) {
        changed = this.removeConfig(previous);
      }
      const sourceChanged =
        previous !== undefined && previous.sourceHash !== sourceHash;
      if (sourceChanged && authoritative) {
        changed = (await this.removeInstallation(previous)) || changed;
      }
      this.manifest.upsert({
        pluginId: plugin.id,
        name: plugin.name,
        sourceType: plugin.sourceType,
        sourceSpec: plugin.sourceSpec,
        sourceHash,
        optionsHash,
        installedPath: sourceChanged ? undefined : previous?.installedPath,
        installedVersion: sourceChanged
          ? undefined
          : previous?.installedVersion,
        latestVersion: previous?.latestVersion,
        updateAvailable: previous?.updateAvailable,
        status: 'disabled',
        cliInstalled: sourceChanged ? false : previous?.cliInstalled,
        fileName: plugin.fileName ?? undefined,
        fileSize: plugin.fileSize ?? undefined,
        fileChecksum: plugin.fileChecksum ?? undefined,
        updatedAt: now,
      });
      return changed;
    }

    // 注册前快照可能属于旧租户：已有受管插件且来源变化时不做破坏性替换。
    if (!authoritative && previous && previous.sourceHash !== sourceHash) {
      this.manifest.upsert({
        ...previous,
        status: 'pending',
        error: '等待注册后按正确租户对账',
        updatedAt: now,
      });
      return false;
    }

    const installed = this.isInstalled(plugin, previous, sourceHash);
    let changed = false;
    let installedPath =
      previous?.sourceHash === sourceHash ? previous?.installedPath : undefined;
    let installedVersion =
      previous?.sourceHash === sourceHash
        ? previous?.installedVersion
        : undefined;
    let cliInstalled = previous?.cliInstalled ?? false;
    let baseGlobalRaw: string | null | undefined;

    if (!installed) {
      this.manifest.upsert({
        ...this.baseEntry(plugin, previous, sourceHash, optionsHash, now),
        status: 'installing',
        // 安装失败时仍保留上一份受管账目，确保下轮能精确清理/恢复。
        configuredEntry: previous?.configuredEntry,
        installedPath: previous?.installedPath,
        cliInstalled: previous?.cliInstalled,
      });
      if (plugin.sourceType === 'file') {
        // 独立模式由调用方随请求带入字节；注册模式仍只认 server 的受控下载地址。
        const buffer = fileBytes?.get(plugin.id) ?? (await this.downloadFile(plugin));
        const installer = this.deps.installFile ?? installFilePlugin;
        const result = installer(this.deps.workDir, plugin, buffer);
        installedPath = result.installedPath;
        installedVersion = result.installedVersion;
      } else {
        const globalPath = this.globalConfigPath();
        baseGlobalRaw = readTextIfExists(globalPath);
        try {
          const result = await this.cli('add', plugin.sourceSpec!);
          installedVersion =
            extractVersionFromOutput(`${result.stdout}\n${result.stderr}`) ??
            installedVersion;
          if (
            previous &&
            previous.sourceHash !== sourceHash &&
            previous.cliInstalled
          ) {
            // 旧 target 曾由本同步器安装：先装新再删旧，失败时保留旧配置且下轮可重试。
            await this.cli('remove', previous.sourceSpec!);
          }
          cliInstalled = true;
        } catch (err) {
          restoreConfigRaw(globalPath, baseGlobalRaw);
          throw err;
        }
      }
      changed = true;
    }

    const configChanged = this.ensureConfigured(
      plugin,
      previous,
      desiredEntry,
      baseGlobalRaw,
    );
    changed = configChanged || changed;
    const verified = this.verifyConfigured(plugin, desiredEntry);
    if (!verified.ok) throw new Error(verified.detail);

    const preserveActive =
      previous?.status === 'active' &&
      installed &&
      !configChanged &&
      previous.sourceHash === sourceHash &&
      previous.optionsHash === optionsHash &&
      previous.configuredEntry?.package === desiredEntry?.package &&
      previous.configuredEntry?.optionsHash === desiredEntry?.optionsHash;
    this.manifest.upsert({
      pluginId: plugin.id,
      name: plugin.name,
      sourceType: plugin.sourceType,
      sourceSpec: plugin.sourceSpec,
      sourceHash,
      optionsHash,
      configuredEntry: desiredEntry,
      installedPath,
      // `opencode plugin add` 输出未必带版本号；回退到已装/已检测的版本，避免页面误报“未安装”。
      installedVersion:
        installedVersion ??
        previous?.installedVersion ??
        previous?.latestVersion,
      latestVersion: previous?.latestVersion,
      updateAvailable: previous?.updateAvailable,
      status: preserveActive ? 'active' : 'pending',
      cliInstalled,
      fileName: plugin.fileName ?? undefined,
      fileSize: plugin.fileSize ?? undefined,
      fileChecksum: plugin.fileChecksum ?? undefined,
      updatedAt: now,
    });
    return changed;
  }

  private async removeOne(previous: PluginManifestEntry): Promise<boolean> {
    this.manifest.upsert({
      ...previous,
      status: 'removing',
      error: undefined,
      updatedAt: new Date().toISOString(),
    });
    let changed = this.removeConfig(previous);
    if (previous.sourceType === 'file') {
      removeManagedFilePlugin(
        this.deps.workDir,
        previous.pluginId,
        previous.installedPath,
      );
    } else if (previous.cliInstalled) {
      const globalPath = this.globalConfigPath();
      const before = readTextIfExists(globalPath);
      try {
        await this.cli('remove', previous.sourceSpec!);
      } catch (err) {
        restoreConfigRaw(globalPath, before);
        throw err;
      }
      // CLI remove 可能删除同包名的用户条目；以 CLI 前原文恢复，再仅移除受管指纹。
      restoreConfigRaw(globalPath, before);
      changed = this.removeConfig(previous) || changed;
    }
    this.manifest.remove(previous.pluginId);
    return changed;
  }

  private async removeInstallation(
    previous: PluginManifestEntry,
  ): Promise<boolean> {
    if (previous.sourceType === 'file') {
      removeManagedFilePlugin(
        this.deps.workDir,
        previous.pluginId,
        previous.installedPath,
      );
      return true;
    }
    if (!previous.cliInstalled) return false;
    const globalPath = this.globalConfigPath();
    const before = readTextIfExists(globalPath);
    try {
      await this.cli('remove', previous.sourceSpec!);
    } catch (err) {
      restoreConfigRaw(globalPath, before);
      throw err;
    }
    restoreConfigRaw(globalPath, before);
    return true;
  }

  private ensureConfigured(
    plugin: PluginDefinition,
    previous: PluginManifestEntry | undefined,
    desired: PluginManifestEntry['configuredEntry'],
    baseGlobalRaw?: string | null,
  ): boolean {
    const filePath =
      plugin.sourceType === 'file'
        ? path.join(this.deps.workDir, 'opencode.json')
        : this.globalConfigPath();
    const sameFingerprint =
      previous?.configuredEntry?.package === desired?.package &&
      previous?.configuredEntry?.optionsHash === desired?.optionsHash;
    const result = reconcilePluginConfig({
      filePath,
      ...(plugin.sourceType === 'file' ? {} : { baseRaw: baseGlobalRaw }),
      remove:
        previous?.configuredEntry && !sameFingerprint
          ? [previous.configuredEntry]
          : [],
      upsert: desired
        ? [{ fingerprint: desired, options: plugin.options ?? {} }]
        : [],
    });
    return result.changed;
  }

  private removeConfig(previous: PluginManifestEntry): boolean {
    if (!previous.configuredEntry) return false;
    const filePath =
      previous.sourceType === 'file'
        ? path.join(this.deps.workDir, 'opencode.json')
        : this.globalConfigPath();
    const result = reconcilePluginConfig({
      filePath,
      remove: [previous.configuredEntry],
    });
    const verified = verifyPluginConfig(
      filePath,
      previous.configuredEntry,
      {},
      false,
    );
    if (!verified.ok) throw new Error(verified.detail);
    return result.changed;
  }

  private verifyConfigured(
    plugin: PluginDefinition,
    desired: PluginManifestEntry['configuredEntry'],
  ): ConfigVerification {
    if (!desired) return { ok: false, detail: '缺少 configuredEntry' };
    const filePath =
      plugin.sourceType === 'file'
        ? path.join(this.deps.workDir, 'opencode.json')
        : this.globalConfigPath();
    return verifyPluginConfig(filePath, desired, plugin.options ?? {}, true);
  }

  private isInstalled(
    plugin: PluginDefinition,
    previous: PluginManifestEntry | undefined,
    sourceHash: string,
  ): boolean {
    if (!previous || previous.sourceHash !== sourceHash) return false;
    if (previous.status === 'failed' && previous.failurePhase === 'install')
      return false;
    if (plugin.sourceType === 'file') {
      const expected = path.resolve(
        this.deps.workDir,
        '.vteam',
        'plugins',
        plugin.id,
      );
      return (
        previous.installedPath !== undefined &&
        path.resolve(previous.installedPath) === expected &&
        fs.existsSync(path.join(expected, 'package.json'))
      );
    }
    return previous.cliInstalled === true;
  }

  private baseEntry(
    plugin: PluginDefinition,
    previous: PluginManifestEntry | undefined,
    sourceHash: string,
    optionsHash: string,
    now: string,
  ): PluginManifestEntry {
    return {
      pluginId: plugin.id,
      name: plugin.name,
      sourceType: plugin.sourceType,
      sourceSpec: plugin.sourceSpec,
      sourceHash,
      optionsHash,
      configuredEntry: previous?.configuredEntry,
      installedVersion: previous?.installedVersion,
      latestVersion: previous?.latestVersion,
      updateAvailable: previous?.updateAvailable,
      status: 'pending',
      updatedAt: now,
    };
  }

  private sourceHash(plugin: PluginDefinition): string {
    const value =
      plugin.sourceType === 'file'
        ? `file\0${plugin.fileChecksum ?? plugin.fileName ?? ''}\0${plugin.fileSize ?? ''}\0${path.extname(plugin.fileName ?? '').toLowerCase()}`
        : `${plugin.sourceType}\0${plugin.sourceSpec ?? ''}`;
    return createHash('sha256').update(value).digest('hex');
  }

  private globalConfigPath(): string {
    const scope = this.deps.isolationScope;
    return resolveGlobalConfigPath(
      path.join(scope.configHome, 'opencode'),
      scope.configFile,
    );
  }

  private async fetchSnapshot(): Promise<PluginListResponse> {
    const base = this.deps.serverUrl.replace(/\/+$/, '');
    const response = await this.fetch(`${base}/api/v1/worker/plugins`, {
      headers: {
        [WORKER_TOKEN_HEADER]: this.deps.workerToken,
        'x-worker-id': this.deps.workerId,
      },
    });
    if (!response.ok)
      throw new Error(`拉取插件配置失败: HTTP ${response.status}`);
    const text = await readBoundedText(response, 1024 * 1024);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('插件配置响应不是合法 JSON');
    }
    const snapshot = parsePluginListResponse(json);
    if (snapshot.workerId !== this.deps.workerId) {
      throw new Error(
        '插件配置响应 workerId 与当前 worker 不一致（拒绝跨租户对账）',
      );
    }
    return snapshot;
  }

  private async downloadFile(plugin: PluginDefinition): Promise<Buffer> {
    if (!plugin.fileDownloadPath)
      throw new Error('文件插件缺少 fileDownloadPath');
    const base = new URL(this.deps.serverUrl);
    const download = new URL(plugin.fileDownloadPath, base);
    if (
      download.origin !== base.origin ||
      !download.pathname.startsWith('/api/v1/worker/plugins/')
    ) {
      throw new Error(
        '文件插件下载地址非法（仅允许当前 server 的 worker 插件端点）',
      );
    }
    const response = await this.fetch(download.toString(), {
      headers: {
        [WORKER_TOKEN_HEADER]: this.deps.workerToken,
        'x-worker-id': this.deps.workerId,
      },
    });
    if (!response.ok)
      throw new Error(`下载插件文件失败: HTTP ${response.status}`);
    const buffer = await readBoundedResponseBuffer(response);
    if (buffer.length > PLUGIN_FILE_SIZE_LIMIT)
      throw new Error('插件文件超过 20MB');
    return buffer;
  }

  private async fetch(
    input: RequestInfo | URL,
    init: RequestInit = {},
  ): Promise<Response> {
    const fetchImpl = this.deps.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    timer.unref?.();
    try {
      return await fetchImpl(input, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async cli(
    action: PluginCliAction,
    target: string,
  ): Promise<PluginCliResult> {
    const endpoint = this.deps.serveEndpoint?.();
    const needsServer = action === 'check' || action === 'update';
    const options: Parameters<typeof runPluginCli>[2] = {
      command: this.deps.command,
      isolationScope: this.deps.isolationScope,
      cwd: this.deps.workDir,
      serverUrl: needsServer ? endpoint?.baseUrl : undefined,
      serverPassword: needsServer ? endpoint?.password : undefined,
      logger: this.deps.logger,
    };
    return (this.deps.runCli ?? runPluginCli)(action, target, options);
  }

  private async doCommand(
    action: 'check' | 'update',
    pluginId: string,
  ): Promise<PluginCommandResult> {
    try {
      const snapshot = await this.fetchSnapshot();
      const plugin = snapshot.items.find((item) => item.id === pluginId);
      if (!plugin) throw new Error('目标插件不存在于当前 worker 空间');
      if (plugin.sourceType === 'file')
        throw new Error('文件插件不支持 check/update');
      const state = this.manifest.read();
      if (!plugin.enabled) {
        await this.syncOne(plugin, state.plugins[pluginId], true);
        const status = this.statusSnapshot().find(
          (entry) => entry.pluginId === pluginId,
        );
        return { ok: status?.status === 'disabled', pluginId, status };
      }
      const previous = state.plugins[pluginId];
      const sourceHash = this.sourceHash(plugin);
      const optionsHash = hashPluginOptions(plugin.options);
      const installed =
        plugin.enabled && this.isInstalled(plugin, previous, sourceHash);
      let syncedChanged = false;
      if (
        plugin.enabled &&
        (!installed || previous?.optionsHash !== optionsHash)
      ) {
        syncedChanged = await this.syncOne(plugin, previous, true);
      }

      const endpoint = this.deps.serveEndpoint?.();
      if (!endpoint?.baseUrl) throw new Error('当前 serve baseUrl 未就绪');
      const globalPath = this.globalConfigPath();
      const before =
        action === 'update' ? readTextIfExists(globalPath) : undefined;
      let result: PluginCliResult;
      try {
        result = await this.cli(action, plugin.sourceSpec!);
      } catch (err) {
        if (action === 'update') restoreConfigRaw(globalPath, before ?? null);
        throw err;
      }
      const current =
        this.manifest.read().plugins[pluginId] ??
        this.baseEntry(
          plugin,
          previous,
          sourceHash,
          optionsHash,
          new Date().toISOString(),
        );
      const output = `${result.stdout}\n${result.stderr}`;
      const parsedVersion = extractVersionFromOutput(output);
      const noUpdate =
        /\b(?:up[ -]to[ -]date|no updates?|latest version installed)\b/i.test(
          output,
        );
      const hasUpdate =
        /\b(?:update available|outdated|newer version|upgrade available)\b/i.test(
          output,
        );
      const latestVersion =
        parsedVersion ??
        (noUpdate ? current.installedVersion : current.latestVersion);
      const installedVersion =
        action === 'update'
          ? (parsedVersion ?? current.installedVersion)
          : // check 的输出就是 serve 侧的实际版本（`<name> <ver> (current)`）：
            // 历史记账为空时用它回填，否则页面永远显示「已安装版本: —」。
            (current.installedVersion ?? parsedVersion);
      const updateAvailable =
        action === 'update'
          ? false
          : hasUpdate ||
            (!noUpdate &&
              Boolean(
                latestVersion &&
                installedVersion &&
                compareVersions(latestVersion, installedVersion) > 0,
              ));

      if (action === 'update') {
        restoreConfigRaw(globalPath, before ?? null);
        if (plugin.enabled)
          this.ensureConfigured(
            plugin,
            current,
            configuredEntryFor(plugin),
            before ?? null,
          );
      }
      const nextStatus =
        action === 'check'
          ? current.status === 'active' || current.status === 'disabled'
            ? current.status
            : 'pending'
          : plugin.enabled
            ? 'pending'
            : 'disabled';
      this.manifest.upsert({
        ...current,
        sourceHash,
        optionsHash,
        installedVersion,
        latestVersion,
        updateAvailable,
        status: nextStatus,
        error: undefined,
        failurePhase:
          nextStatus === 'pending' ? current.failurePhase : undefined,
        updatedAt: new Date().toISOString(),
      });
      const needsReload =
        action === 'update' || syncedChanged || current.status === 'pending';
      if (plugin.enabled && needsReload) {
        await this.reloadAndVerify(
          `plugin-${action} ${pluginId}`,
          this.manifest.read(),
          true,
        );
      }
      const status = this.statusSnapshot().find(
        (entry) => entry.pluginId === pluginId,
      );
      const converged =
        status?.status === 'active' || status?.status === 'disabled';
      const commandOk = action === 'check' || converged;
      this.manifest.markDirty(!converged);
      return { ok: commandOk, pluginId, status };
    } catch (err) {
      const message = errorMessage(err);
      this.recordFailure(pluginId, 'command', err);
      this.deps.logger?.warn(
        `[plugin-sync] ${action} ${pluginId} 失败: ${message}`,
      );
      return {
        ok: false,
        pluginId,
        error: message,
        status: this.statusSnapshot().find(
          (entry) => entry.pluginId === pluginId,
        ),
      };
    }
  }

  private async reloadAndVerify(
    reason: string,
    state: Awaited<ReturnType<PluginManifestStore['read']>>,
    forceReload: boolean,
  ): Promise<ConfigReloadOutcome | undefined> {
    const pendingCount = Object.values(state.plugins).filter(
      (entry) => entry.status === 'pending' && entry.configuredEntry,
    ).length;
    // 纯删除/停用没有 pending 条目，但配置变化仍需一次 reload 才能从 serve 卸载。
    if (pendingCount === 0 && !forceReload) return undefined;
    const endpoint = this.deps.serveEndpoint?.();
    if (!endpoint?.baseUrl || !this.deps.reloadConfig) {
      for (const entry of Object.values(state.plugins)) {
        if (entry.status !== 'pending') continue;
        this.manifest.upsert({
          ...entry,
          error: '等待 serve 热重载与 loading plugin 日志证据',
          updatedAt: new Date().toISOString(),
        });
      }
      return undefined;
    }
    const verify = this.createReloadVerifier(reason);
    const result = await this.deps.reloadConfig(reason, verify);
    return result.outcome;
  }

  private async settlePendingPluginLogs(
    pending: PluginManifestEntry[],
    beforeLogs: string[],
    reason: string,
  ): Promise<void> {
    const settleMs = this.deps.settleMs ?? DEFAULT_PLUGIN_LOG_SETTLE_MS;
    const deadline = Date.now() + Math.max(0, settleMs);
    let newLogs = takeNewLines(beforeLogs, this.deps.recentLogs?.() ?? []);
    const evidenceFor = (entry: PluginManifestEntry): boolean => {
      const plugin = this.definitionFromManifest(entry);
      const identifiers = pluginLogIdentifiers(plugin, entry);
      return newLogs.some(
        (line) =>
          identifiers.some((id) => line.includes(id)) &&
          (/loading plugin/i.test(line) ||
            /level=ERROR/i.test(line) ||
            /failed to load plugin|plugin.*(?:failed|error)/i.test(line)),
      );
    };
    while (
      pending.some((entry) => !evidenceFor(entry)) &&
      Date.now() < deadline
    ) {
      await sleep(PLUGIN_LOG_POLL_MS);
      newLogs = takeNewLines(beforeLogs, this.deps.recentLogs?.() ?? []);
    }
    for (const entry of pending) {
      // 确认期间其它命令可能已把该插件置为 disabled/removing；不要覆盖更新后的状态。
      const current = this.manifest.read().plugins[entry.pluginId];
      if (!current || current.status !== 'pending') continue;
      const plugin = this.definitionFromManifest(current);
      const identifiers = pluginLogIdentifiers(plugin, current);
      const loadEvidence = newLogs.some(
        (line) =>
          /loading plugin/i.test(line) &&
          identifiers.some((id) => line.includes(id)),
      );
      const errorEvidence = newLogs.find(
        (line) =>
          identifiers.some((id) => line.includes(id)) &&
          (/level=ERROR/i.test(line) ||
            /failed to load plugin|plugin.*(?:failed|error)/i.test(line)),
      );
      const filePath =
        current.sourceType === 'file'
          ? path.join(this.deps.workDir, 'opencode.json')
          : this.globalConfigPath();
      const local = verifyPluginConfig(
        filePath,
        current.configuredEntry!,
        undefined,
        true,
      );
      if (!local.ok) {
        this.manifest.upsert({
          ...current,
          status: 'failed',
          failurePhase: 'configure',
          error: local.detail,
          updatedAt: new Date().toISOString(),
        });
      } else if (errorEvidence) {
        this.manifest.upsert({
          ...current,
          status: 'failed',
          failurePhase: 'reload',
          error: 'serve 插件加载日志报错（详见最近 loading plugin 日志）',
          updatedAt: new Date().toISOString(),
        });
      } else if (loadEvidence) {
        this.manifest.upsert({
          ...current,
          status: 'active',
          error: undefined,
          failurePhase: undefined,
          updatedAt: new Date().toISOString(),
        });
      } else {
        this.manifest.upsert({
          ...current,
          status: 'pending',
          failurePhase: 'reload',
          error: `已安装并配置，但尚无 loading plugin 日志证据（${reason}）`,
          updatedAt: new Date().toISOString(),
        });
      }
    }
  }

  private async queryPluginApi(
    endpoint: { baseUrl: string; password: string | null },
    directory: string,
  ): Promise<ConfigVerification> {
    try {
      const auth = endpoint.password
        ? `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString('base64')}`
        : undefined;
      const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/api/plugin?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
      const response = await this.fetch(url, {
        headers: auth ? { Authorization: auth } : {},
      });
      if (!response.ok)
        return {
          ok: true,
          detail: `GET /api/plugin 辅助探测 HTTP ${response.status}（不作为 active 判据）`,
        };
      await readBoundedText(response, 1024 * 1024);
      return {
        ok: true,
        detail:
          'GET /api/plugin 辅助探测完成（active 仍需 loading plugin 日志）',
      };
    } catch (err) {
      return {
        ok: true,
        detail: `GET /api/plugin 辅助探测失败（不影响配置回读）: ${errorMessage(err)}`,
      };
    }
  }

  private definitionFromManifest(entry: PluginManifestEntry): PluginDefinition {
    return {
      id: entry.pluginId,
      name: entry.name ?? entry.pluginId,
      sourceType: entry.sourceType,
      sourceSpec: entry.sourceSpec,
      options: {},
      enabled: true,
    };
  }

  private recordFailure(
    pluginId: string,
    phase: PluginManifestEntry['failurePhase'],
    err: unknown,
  ): void {
    try {
      const state = this.manifest.read();
      const previous = state.plugins[pluginId];
      // 未知 id（例如无效显式命令）不伪造 manifest 条目，只保留 dirty 标记。
      if (!previous) {
        this.manifest.markDirty(true);
        return;
      }
      this.manifest.upsert({
        ...previous,
        status: 'failed',
        failurePhase: phase,
        error: errorMessage(err).slice(0, 2000),
        updatedAt: new Date().toISOString(),
      });
      this.manifest.markDirty(true);
    } catch (manifestErr) {
      this.deps.logger?.warn(
        `[plugin-sync] 记录插件失败状态失败: ${errorMessage(manifestErr)}`,
      );
    }
  }

  private hasPendingEnabled(
    state: Awaited<ReturnType<PluginManifestStore['read']>>,
  ): boolean {
    return Object.values(state.plugins).some(
      (entry) => entry.status === 'pending',
    );
  }

  private refreshDirtyFromStatuses(): void {
    try {
      const state = this.manifest.read();
      const dirty = Object.values(state.plugins).some(
        (entry) =>
          entry.status === 'pending' ||
          entry.status === 'failed' ||
          entry.status === 'installing' ||
          entry.status === 'removing',
      );
      this.manifest.markDirty(dirty);
    } catch (err) {
      this.deps.logger?.warn(
        `[plugin-sync] 刷新 dirty 状态失败: ${errorMessage(err)}`,
      );
    }
  }
}

async function readBoundedText(
  response: Response,
  limit: number,
): Promise<string> {
  const buffer = await readBoundedResponseBuffer(response, limit);
  return buffer.toString('utf8');
}

function restoreConfigRaw(filePath: string, raw: string | null): void {
  if (raw === null) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      /* 从未存在 */
    }
  } else {
    atomicWriteText(filePath, raw);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function takeNewLines(before: string[], after: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of after) {
    const count = counts.get(line) ?? 0;
    if (count > 0) {
      counts.set(line, count - 1);
    } else {
      added.push(line);
    }
  }
  return added;
}

function pluginLogIdentifiers(
  plugin: PluginDefinition,
  entry: PluginManifestEntry,
): string[] {
  const spec = plugin.sourceSpec ?? '';
  const packageName =
    plugin.sourceType === 'npm'
      ? spec.replace(/@[^@/]+$/, '')
      : (spec
          .replace(/[#].*$/, '')
          .replace(/\/$/, '')
          .split('/')
          .pop() ?? '');
  const values = [
    plugin.id,
    spec,
    packageName.replace(/\.git$/, ''),
    entry.installedPath ?? '',
    entry.configuredEntry?.package ?? '',
  ].filter((value) => value.length > 0);
  if (plugin.sourceType === 'file') {
    values.push(`.vteam/plugins/${plugin.id}`, `.vteam\\plugins\\${plugin.id}`);
  }
  return [...new Set(values)];
}

function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value
      .split('-')[0]
      .split('.')
      .map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
