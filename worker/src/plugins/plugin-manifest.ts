/** 插件受管清单：删除/清理的唯一事实源，损坏时 fail-closed。 */

import * as path from 'path';
import { atomicWriteText, readTextIfExists } from './plugin-config';
import {
  assertSafePluginId,
  emptyPluginManifest,
  isPluginSourceType,
  isPluginStatus,
  PluginManifest,
  PluginManifestEntry,
  PluginStatusEntry,
  toPluginStatusEntry,
} from './plugin-types';

export const PLUGIN_MANIFEST_FILE = '.opencode-worker-plugins.json';

export class PluginManifestStore {
  readonly filePath: string;

  constructor(workDir: string) {
    this.filePath = path.join(workDir, PLUGIN_MANIFEST_FILE);
  }

  read(): PluginManifest {
    const raw = readTextIfExists(this.filePath);
    if (raw === null) return emptyPluginManifest();
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `插件 manifest 损坏（拒绝覆盖以免丢失受管账目）: ${(err as Error).message}`,
      );
    }
    return validateManifest(value);
  }

  write(manifest: PluginManifest): void {
    atomicWriteText(this.filePath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  upsert(entry: PluginManifestEntry): void {
    const manifest = this.read();
    manifest.plugins[entry.pluginId] = { ...entry };
    this.write(manifest);
  }

  remove(pluginId: string): void {
    const manifest = this.read();
    if (!manifest.plugins[pluginId]) return;
    delete manifest.plugins[pluginId];
    this.write(manifest);
  }

  markDirty(dirty: boolean): void {
    const manifest = this.read();
    if (manifest.dirty === dirty) return;
    manifest.dirty = dirty;
    this.write(manifest);
  }

  statusSnapshot(): PluginStatusEntry[] {
    const manifest = this.read();
    return Object.values(manifest.plugins)
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
      .map(toPluginStatusEntry);
  }
}

function validateManifest(value: unknown): PluginManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('插件 manifest 根必须是对象');
  }
  const raw = value as {
    version?: unknown;
    dirty?: unknown;
    plugins?: unknown;
  };
  if (raw.version !== 1 || typeof raw.dirty !== 'boolean') {
    throw new Error('插件 manifest version/dirty 非法');
  }
  if (
    raw.plugins === null ||
    typeof raw.plugins !== 'object' ||
    Array.isArray(raw.plugins)
  ) {
    throw new Error('插件 manifest plugins 必须是对象');
  }
  const plugins: Record<string, PluginManifestEntry> = {};
  for (const [key, item] of Object.entries(
    raw.plugins as Record<string, unknown>,
  )) {
    assertSafePluginId(key);
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`插件 manifest 条目 ${key} 必须是对象`);
    }
    const row = item as Record<string, unknown>;
    assertSafePluginId(row.pluginId);
    if (row.pluginId !== key)
      throw new Error(`插件 manifest key 与 pluginId 不一致: ${key}`);
    if (!isPluginSourceType(row.sourceType) || !isPluginStatus(row.status)) {
      throw new Error(`插件 manifest 条目 ${key} sourceType/status 非法`);
    }
    if (
      typeof row.sourceHash !== 'string' ||
      typeof row.optionsHash !== 'string' ||
      typeof row.updatedAt !== 'string'
    ) {
      throw new Error(`插件 manifest 条目 ${key} 缺少哈希/时间`);
    }
    if (
      row.sourceType !== 'file' &&
      (typeof row.sourceSpec !== 'string' || row.sourceSpec === '')
    ) {
      throw new Error(`插件 manifest 条目 ${key} 缺少 sourceSpec`);
    }
    plugins[key] = {
      pluginId: key,
      name: typeof row.name === 'string' ? row.name : undefined,
      sourceType: row.sourceType,
      sourceSpec: typeof row.sourceSpec === 'string' ? row.sourceSpec : null,
      sourceHash: row.sourceHash,
      optionsHash: row.optionsHash,
      configuredEntry: isConfiguredEntry(row.configuredEntry)
        ? row.configuredEntry
        : undefined,
      installedPath:
        typeof row.installedPath === 'string' ? row.installedPath : undefined,
      installedVersion:
        typeof row.installedVersion === 'string'
          ? row.installedVersion
          : undefined,
      latestVersion:
        typeof row.latestVersion === 'string' ? row.latestVersion : undefined,
      updateAvailable:
        typeof row.updateAvailable === 'boolean'
          ? row.updateAvailable
          : undefined,
      status: row.status,
      error:
        typeof row.error === 'string' ? row.error.slice(0, 2000) : undefined,
      failurePhase: isFailurePhase(row.failurePhase)
        ? row.failurePhase
        : undefined,
      cliInstalled:
        typeof row.cliInstalled === 'boolean' ? row.cliInstalled : undefined,
      fileName: typeof row.fileName === 'string' ? row.fileName : undefined,
      fileSize: typeof row.fileSize === 'number' ? row.fileSize : undefined,
      fileChecksum:
        typeof row.fileChecksum === 'string' ? row.fileChecksum : undefined,
      updatedAt: row.updatedAt,
    };
  }
  return { version: 1, dirty: raw.dirty, plugins };
}

function isConfiguredEntry(
  value: unknown,
): value is PluginManifestEntry['configuredEntry'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const row = value as Record<string, unknown>;
  return typeof row.package === 'string' && typeof row.optionsHash === 'string';
}

function isFailurePhase(
  value: unknown,
): value is PluginManifestEntry['failurePhase'] {
  return (
    typeof value === 'string' &&
    ['fetch', 'install', 'configure', 'reload', 'command'].includes(value)
  );
}
