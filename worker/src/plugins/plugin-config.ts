/** JSONC 配置合并：只修改 manifest 精确登记的受管插件条目，保留其它设置/注释。 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import {
  applyEdits,
  getNodeValue,
  modify,
  parse,
  ParseError,
  ModificationOptions,
  parseTree,
} from 'jsonc-parser';
import {
  canonicalJson,
  ConfiguredPluginEntry,
  PluginDefinition,
} from './plugin-types';

const FORMATTING: ModificationOptions = {
  formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
};

export function hashPluginOptions(
  options: Record<string, unknown> | null | undefined,
): string {
  return createHash('sha256')
    .update(canonicalJson(options ?? {}))
    .digest('hex');
}

export function readTextIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** 同目录临时文件 + rename；配置文件（可能含 secret）恒为 0600。 */
export function atomicWriteText(
  filePath: string,
  content: string,
  mode = 0o600,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(temp, 'wx', mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, filePath);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 已关闭/失败由原异常负责 */
      }
    }
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* rename 成功后 temp 已不存在 */
    }
  }
}

function parseErrors(raw: string): ParseError[] {
  const errors: ParseError[] = [];
  parseTree(raw, errors, { allowTrailingComma: true });
  return errors;
}

function parseConfigObject(
  raw: string,
  filePath: string,
): Record<string, unknown> {
  const errors = parseErrors(raw);
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(
      `JSONC 解析失败 ${filePath}:${first.offset + 1}（${first.error}）`,
    );
  }
  const value = parse(raw, undefined, { allowTrailingComma: true }) as unknown;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`配置根必须是对象: ${filePath}`);
  }
  return value as Record<string, unknown>;
}

function configPlugins(raw: string, filePath: string): unknown[] {
  const config = parseConfigObject(raw, filePath);
  const plugins = config.plugins;
  if (plugins === undefined) return [];
  if (!Array.isArray(plugins))
    throw new Error(`配置 plugins 必须是数组: ${filePath}`);
  return plugins;
}

function matchesConfiguredEntry(
  value: unknown,
  fingerprint: ConfiguredPluginEntry,
): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const row = value as Record<string, unknown>;
  return (
    row.package === fingerprint.package &&
    hashPluginOptions(
      row.options as Record<string, unknown> | null | undefined,
    ) === fingerprint.optionsHash
  );
}

export interface ReconcilePluginConfigOptions {
  filePath: string;
  /** CLI 改写前的原文；传入时以它为基础，避免 CLI 产生的重复 string 条目。 */
  baseRaw?: string | null;
  remove?: ConfiguredPluginEntry[];
  upsert?: Array<{
    fingerprint: ConfiguredPluginEntry;
    options: Record<string, unknown>;
  }>;
}

/**
 * 精确对账 plugins 数组：
 * - remove 只匹配 manifest 中的 package + optionsHash；
 * - upsert 先移除同指纹旧对象，再追加对象形态；
 * - 其它条目（包括同包名的用户条目）原样保留。
 */
export function reconcilePluginConfig(options: ReconcilePluginConfigOptions): {
  changed: boolean;
  raw: string;
} {
  const original =
    options.baseRaw !== undefined
      ? options.baseRaw
      : readTextIfExists(options.filePath);
  let raw = original ?? '{}';
  // 即使无需变更，也校验原文件，避免把坏配置静默覆盖掉。
  configPlugins(raw, options.filePath);

  const remove = options.remove ?? [];
  if (remove.length > 0) {
    const current = configPlugins(raw, options.filePath);
    const indexes: number[] = [];
    const used = new Set<number>();
    for (let index = 0; index < current.length; index++) {
      const hit = remove.findIndex(
        (fingerprint, fi) =>
          !used.has(fi) && matchesConfiguredEntry(current[index], fingerprint),
      );
      if (hit >= 0) {
        used.add(hit);
        indexes.push(index);
      }
    }
    // 倒序删除，避免 jsonc-parser 的数组下标位移。
    for (const index of indexes.sort((a, b) => b - a)) {
      raw = applyEdits(
        raw,
        modify(raw, ['plugins', index], undefined, FORMATTING),
      );
    }
  }

  for (const item of options.upsert ?? []) {
    const current = configPlugins(raw, options.filePath);
    const indexes: number[] = [];
    for (let index = 0; index < current.length; index++) {
      if (matchesConfiguredEntry(current[index], item.fingerprint))
        indexes.push(index);
    }
    const exact = indexes.filter((index) => {
      const row = current[index] as Record<string, unknown>;
      return (
        canonicalJson(row.options ?? {}) === canonicalJson(item.options ?? {})
      );
    });
    // 已精确存在一条时原样保留（幂等：不重写、不移动用户注释）。
    if (exact.length === 1 && indexes.length === 1) continue;
    for (const index of indexes.sort((a, b) => b - a)) {
      raw = applyEdits(
        raw,
        modify(raw, ['plugins', index], undefined, FORMATTING),
      );
    }
    const value = {
      package: item.fingerprint.package,
      options: item.options ?? {},
    };
    raw = applyEdits(raw, modify(raw, ['plugins', -1], value, FORMATTING));
  }

  const changed = raw !== (original ?? '{}');
  if (changed)
    atomicWriteText(options.filePath, raw.endsWith('\n') ? raw : `${raw}\n`);
  return { changed, raw };
}

/** 写后回读：受管对象必须恰好出现一次，options 逐字一致。 */
export function verifyPluginConfig(
  filePath: string,
  fingerprint: ConfiguredPluginEntry,
  options: Record<string, unknown> | undefined,
  present: boolean,
): { ok: boolean; detail: string } {
  try {
    const raw = readTextIfExists(filePath) ?? '{}';
    const hits = configPlugins(raw, filePath).filter((entry) =>
      matchesConfiguredEntry(entry, fingerprint),
    );
    const exact =
      options === undefined
        ? hits
        : hits.filter((entry) => {
            const row = entry as Record<string, unknown>;
            return (
              canonicalJson(row.options ?? {}) === canonicalJson(options ?? {})
            );
          });
    if (present && exact.length === 1)
      return { ok: true, detail: `配置已回读: ${fingerprint.package}` };
    if (!present && hits.length === 0)
      return { ok: true, detail: `配置已移除: ${fingerprint.package}` };
    return {
      ok: false,
      detail: present
        ? `配置回读失败: ${fingerprint.package} 精确条目数=${exact.length}`
        : `配置回读仍残留受管条目: ${fingerprint.package}`,
    };
  } catch (err) {
    return { ok: false, detail: `配置回读异常: ${(err as Error).message}` };
  }
}

/** 全局配置优先沿用已存在的 jsonc，避免把用户注释迁到另一文件。 */
export function resolveGlobalConfigPath(
  configDir: string,
  preferredJsonPath: string,
): string {
  const jsonc = path.join(configDir, 'opencode.jsonc');
  if (fs.existsSync(jsonc)) return jsonc;
  return preferredJsonPath;
}

export function configuredEntryFor(
  plugin: PluginDefinition,
  installedPath?: string,
): ConfiguredPluginEntry {
  return {
    package:
      plugin.sourceType === 'file'
        ? `./.vteam/plugins/${plugin.id}`
        : plugin.sourceSpec!,
    optionsHash: hashPluginOptions(plugin.options),
  };
}

/** 便于测试/诊断：确认 jsonc-parser 树可解析（不改变文件）。 */
export function inspectJsonc(raw: string): unknown {
  const errors = parseErrors(raw);
  if (errors.length > 0) throw new Error(`JSONC 解析失败: ${errors[0].error}`);
  const tree = parseTree(raw, undefined, { allowTrailingComma: true });
  return tree ? getNodeValue(tree) : undefined;
}
