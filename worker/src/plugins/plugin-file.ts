/** 文件插件下载校验、安全 zip 解压与原子替换。 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import AdmZip from 'adm-zip';
import {
  PLUGIN_FILE_EXTENSIONS,
  PLUGIN_FILE_SIZE_LIMIT,
  PluginDefinition,
} from './plugin-types';

export const MAX_ZIP_ENTRIES = 2000;
export const MAX_ZIP_EXTRACTED_BYTES = 100 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

export interface InstalledFilePlugin {
  installedPath: string;
  installedVersion?: string;
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function validatePluginFile(
  plugin: PluginDefinition,
  buffer: Buffer,
): { extension: 'ts' | 'js' | 'zip'; checksum: string } {
  const fileName = plugin.fileName ?? '';
  const extension = path.extname(fileName).slice(1).toLowerCase();
  if (!(PLUGIN_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error('文件插件仅支持 .ts / .js / .zip');
  }
  if (buffer.length === 0 || buffer.length > PLUGIN_FILE_SIZE_LIMIT) {
    throw new Error(`文件插件大小必须为 1..${PLUGIN_FILE_SIZE_LIMIT} 字节`);
  }
  if (
    plugin.fileSize !== undefined &&
    plugin.fileSize !== null &&
    (!Number.isInteger(plugin.fileSize) || plugin.fileSize !== buffer.length)
  ) {
    throw new Error('文件插件下载大小与服务端元数据不一致');
  }
  const checksum = sha256Hex(buffer);
  if (!plugin.fileChecksum || !/^[a-f0-9]{64}$/i.test(plugin.fileChecksum)) {
    throw new Error('文件插件缺少合法 SHA-256 校验值');
  }
  if (checksum.toLowerCase() !== plugin.fileChecksum.toLowerCase()) {
    throw new Error('文件插件 SHA-256 校验失败');
  }
  return { extension: extension as 'ts' | 'js' | 'zip', checksum };
}

/** 有界读取 HTTP 二进制响应；Content-Length 与真实字节数双重限制。 */
export async function readBoundedResponseBuffer(
  response: Response,
  limit = PLUGIN_FILE_SIZE_LIMIT,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`响应超过 ${limit} 字节上限`);
  }
  const body = response.body;
  if (!body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > limit) throw new Error(`响应超过 ${limit} 字节上限`);
    return buffer;
  }
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error(`响应超过 ${limit} 字节上限`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已 cancel */
    }
  }
  return Buffer.concat(chunks, total);
}

export function installFilePlugin(
  workDir: string,
  plugin: PluginDefinition,
  buffer: Buffer,
): InstalledFilePlugin {
  const { extension } = validatePluginFile(plugin, buffer);
  const pluginsRoot = path.join(workDir, '.vteam', 'plugins');
  ensureSafeDirectory(workDir, ['.vteam', 'plugins']);
  const target = path.join(pluginsRoot, plugin.id);
  const staging = path.join(
    pluginsRoot,
    `.${plugin.id}.staging-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    fs.mkdirSync(staging, { mode: 0o700 });
    let installedVersion: string | undefined;
    if (extension === 'zip') {
      installedVersion = extractZipSafely(buffer, staging);
    } else {
      const entryFile = extension === 'js' ? 'index.js' : 'index.ts';
      fs.writeFileSync(path.join(staging, entryFile), buffer, {
        flag: 'wx',
        mode: 0o640,
      });
      const pkg = {
        name: `vteam-worker-plugin-${plugin.id.replace(/_/g, '-')}`,
        version: '1.0.0',
        private: true,
        // .ts 按 OpenCode 插件 ESM 加载；.js 不强制 type=module，保留 CommonJS 语义。
        ...(extension === 'ts' ? { type: 'module' } : {}),
        exports: { '.': `./${entryFile}`, './server': `./${entryFile}` },
      };
      fs.writeFileSync(
        path.join(staging, 'package.json'),
        `${JSON.stringify(pkg, null, 2)}\n`,
        {
          flag: 'wx',
          mode: 0o640,
        },
      );
      installedVersion = pkg.version;
    }
    replaceDirectoryAtomically(staging, target);
    return { installedPath: target, installedVersion };
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* 已提交或清理失败 */
    }
  }
}

/** 只允许删除 manifest 记录且路径精确等于本插件受管目录的条目。 */
export function removeManagedFilePlugin(
  workDir: string,
  pluginId: string,
  installedPath: string | undefined,
): void {
  if (!installedPath) return;
  const expected = path.resolve(workDir, '.vteam', 'plugins', pluginId);
  if (path.resolve(installedPath) !== expected) {
    throw new Error('拒绝删除非受管文件插件路径');
  }
  fs.rmSync(expected, { recursive: true, force: true });
}

function extractZipSafely(buffer: Buffer, staging: string): string | undefined {
  // AdmZip 会清洗 ../ 等名字；先扫描 central directory 原文，确保恶意路径是“拒绝”而非“静默改写”。
  validateRawZipSecurity(buffer);
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();
  if (entries.length === 0 || entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`zip 条目数必须为 1..${MAX_ZIP_ENTRIES}`);
  }

  const files = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    const name = validateZipEntryName(entry.name);
    const unixMode = (entry.header.attr >>> 16) & 0xffff;
    const fileType = unixMode & 0xf000;
    if (fileType === 0xa000) throw new Error(`zip 禁止符号链接: ${name}`);
    if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
      throw new Error(`zip 禁止特殊文件类型: ${name}`);
    }
    if (entry.header.encrypted) throw new Error(`zip 禁止加密条目: ${name}`);
    if (entry.isDirectory) continue;

    const lower = name.toLowerCase();
    if (files.has(lower)) throw new Error(`zip 路径重复: ${name}`);
    for (const existing of files) {
      if (
        existing.startsWith(`${lower}/`) ||
        lower.startsWith(`${existing}/`)
      ) {
        throw new Error(`zip 文件/目录路径冲突: ${name}`);
      }
    }
    const size = entry.header.size;
    if (!Number.isInteger(size) || size < 0)
      throw new Error(`zip 条目大小非法: ${name}`);
    total += size;
    if (total > MAX_ZIP_EXTRACTED_BYTES) {
      throw new Error(`zip 解压后总量超过 ${MAX_ZIP_EXTRACTED_BYTES} 字节`);
    }
    files.add(lower);
  }

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const name = validateZipEntryName(entry.name);
    const data = zip.readFile(entry);
    if (!data) throw new Error(`zip 条目读取失败: ${name}`);
    if (data.length !== entry.header.size)
      throw new Error(`zip 条目大小不一致: ${name}`);
    const destination = path.join(staging, ...name.split('/'));
    // staging 是本函数新建的受信目录；写入前仍校验 realpath 边界。
    const relative = path.relative(staging, destination);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`zip 路径越界: ${name}`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.writeFileSync(destination, data, { flag: 'wx', mode: 0o640 });
  }

  const packagePath = path.join(staging, 'package.json');
  const stat = fs.lstatSync(packagePath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > MAX_PACKAGE_JSON_BYTES
  ) {
    throw new Error('zip 根目录必须包含普通 package.json（且不超过 1MB）');
  }
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as Record<
    string,
    unknown
  >;
  const entry = resolvePackageServerEntry(pkg, staging);
  return typeof pkg.version === 'string'
    ? pkg.version.slice(0, 128)
    : undefined;
}

function validateRawZipSecurity(buffer: Buffer): void {
  const EOCD_SIGNATURE = 0x06054b50;
  const CENTRAL_SIGNATURE = 0x02014b50;
  let eocd = -1;
  for (
    let index = buffer.length - 22;
    index >= Math.max(0, buffer.length - 65_557);
    index--
  ) {
    if (buffer.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip 缺少 EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0 || count > MAX_ZIP_ENTRIES) {
    throw new Error(`zip 条目数必须为 1..${MAX_ZIP_ENTRIES}`);
  }
  if (centralOffset === 0xffffffff) throw new Error('zip ZIP64 不受支持');
  let cursor = centralOffset;
  for (let index = 0; index < count; index++) {
    if (
      cursor + 46 > buffer.length ||
      buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE
    ) {
      throw new Error('zip central directory 损坏');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    const next = nameEnd + extraLength + commentLength;
    if (nameEnd > buffer.length || next > buffer.length)
      throw new Error('zip 条目名越界');
    const name = buffer.toString('utf8', nameStart, nameEnd);
    validateZipEntryName(name);
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const fileType = unixMode & 0xf000;
    if (fileType === 0xa000) throw new Error(`zip 禁止符号链接: ${name}`);
    if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
      throw new Error(`zip 禁止特殊文件类型: ${name}`);
    }
    if ((flags & 0x1) !== 0) throw new Error(`zip 禁止加密条目: ${name}`);
    cursor = next;
  }
}

function validateZipEntryName(rawName: string): string {
  if (
    typeof rawName !== 'string' ||
    rawName.includes('\0') ||
    rawName.includes('\\')
  ) {
    throw new Error('zip 路径非法（禁止 NUL/反斜杠）');
  }
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw new Error('zip 禁止绝对路径');
  }
  const parts = rawName.split('/');
  if (parts.some((part) => part === '..' || part === '')) {
    // 目录 entry 末尾的单个 / 是正常形态。
    if (!(
      parts.at(-1) === '' &&
      parts
        .slice(0, -1)
        .every((part) => part !== '' && part !== '.' && part !== '..')
    )) {
      throw new Error('zip 禁止路径穿越或空路径段');
    }
  }
  if (parts.some((part) => part === '.')) throw new Error('zip 禁止 . 路径段');
  const normalized = parts.filter((part) => part !== '').join('/');
  if (!normalized) throw new Error('zip 路径为空');
  return normalized;
}

function resolvePackageServerEntry(
  pkg: Record<string, unknown>,
  staging: string,
): string {
  const candidates: string[] = [];
  const exportsValue = pkg.exports;
  if (typeof exportsValue === 'string') {
    candidates.push(exportsValue);
  } else if (
    exportsValue !== null &&
    typeof exportsValue === 'object' &&
    !Array.isArray(exportsValue)
  ) {
    const exportsMap = exportsValue as Record<string, unknown>;
    const root = exportsMap['.'];
    const server = exportsMap['./server'];
    if (root !== undefined) candidates.push(...exportTargets(root));
    if (server !== undefined) candidates.push(...exportTargets(server));
  }
  if (candidates.length === 0) {
    for (const name of [
      'server.ts',
      'server.js',
      'server.mjs',
      'server.cjs',
      'index.ts',
      'index.js',
      'index.mjs',
      'index.cjs',
    ]) {
      candidates.push(`./${name}`);
    }
  }
  for (const candidate of candidates) {
    if (
      typeof candidate !== 'string' ||
      candidate.startsWith('/') ||
      candidate.includes('\\')
    )
      continue;
    const destination = path.resolve(staging, candidate);
    const relative = path.relative(staging, destination);
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    try {
      const stat = fs.lstatSync(destination);
      if (stat.isFile() && !stat.isSymbolicLink())
        return relative.split(path.sep).join('/');
    } catch {
      /* 尝试下一个条件导出 */
    }
  }
  throw new Error(
    'zip 包缺少可加载的 server 入口（exports["."]/"./server" 或 server/index 文件）',
  );
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (value !== null && typeof value === 'object') {
    const map = value as Record<string, unknown>;
    const ordered: unknown[] = [];
    for (const key of ['import', 'node', 'default', 'require']) {
      if (map[key] !== undefined) ordered.push(map[key]);
    }
    for (const [key, item] of Object.entries(map)) {
      if (!['types', 'import', 'node', 'default', 'require'].includes(key))
        ordered.push(item);
    }
    return ordered.flatMap(exportTargets);
  }
  return [];
}

function ensureSafeDirectory(base: string, relativeParts: string[]): void {
  let current = base;
  for (const part of relativeParts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`受管插件目录路径不安全: ${current}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        fs.mkdirSync(current, { mode: 0o700 });
      } else {
        throw err;
      }
    }
  }
}

function replaceDirectoryAtomically(staging: string, target: string): void {
  const backup = `${target}.bak-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let movedOld = false;
  try {
    if (fs.existsSync(target) || isSymlink(target)) {
      fs.renameSync(target, backup);
      movedOld = true;
    }
    fs.renameSync(staging, target);
  } catch (err) {
    if (movedOld && !fs.existsSync(target) && fs.existsSync(backup)) {
      try {
        fs.renameSync(backup, target);
      } catch {
        /* 保留 backup 供人工恢复 */
      }
    }
    throw err;
  }
  if (movedOld) {
    try {
      fs.rmSync(backup, { recursive: true, force: true });
    } catch {
      /* 新版本已生效，备份无害 */
    }
  }
}

function isSymlink(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}
