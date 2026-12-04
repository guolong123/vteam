import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { resolve, sep } from 'node:path';
import { FileStorageService } from '../uploads/uploads.service';
import { repairMultipartText } from '../uploads/filename-encoding';
import {
  resolveUploadDir,
  uploadRelativePathOf,
  uploadUrlPath,
  uploadWorkspaceSegment,
  UPLOAD_WORKSPACES_SEGMENT,
} from '../uploads/uploads.constants';
import {
  PLUGIN_ERRORS,
  PLUGIN_FILE_EXTENSIONS,
  PLUGIN_FILE_SIZE_LIMIT,
} from './plugins.constants';

/** multer memoryStorage 产物；校验/数据库提交前不落最终磁盘。 */
export interface MemoryPluginFile {
  originalname: string;
  size: number;
  buffer: Buffer;
}

export interface PluginFileMeta {
  fileName: string;
  fileSize: number;
  fileChecksum: string;
  storageKey: string;
}

@Injectable()
export class PluginFileService {
  /** 校验通过后才原子写入 workspace 上传分区，返回内部存储键。 */
  async save(
    file: MemoryPluginFile,
    workspaceId: string,
  ): Promise<PluginFileMeta> {
    const fileName =
      repairMultipartText(file.originalname).split(/[\\/]/).pop() || 'plugin';
    const ext = (
      FileStorageService.extractExtension(fileName) ?? ''
    ).toLowerCase();
    if (!(PLUGIN_FILE_EXTENSIONS as readonly string[]).includes(ext)) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
        message: '插件文件仅支持 .ts、.js 或 .zip',
      });
    }
    if (
      !Buffer.isBuffer(file.buffer) ||
      file.buffer.length === 0 ||
      file.buffer.length > PLUGIN_FILE_SIZE_LIMIT
    ) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
        message: '插件文件不能为空且不能超过 20MB',
      });
    }

    const dir = resolveUploadDir(workspaceId);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const filename = FileStorageService.generateFilename(fileName);
    const target = resolve(dir, filename);
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.writeFile(temp, file.buffer, { flag: 'wx', mode: 0o600 });
      await fsp.rename(temp, target);
    } catch (err) {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
    return {
      fileName,
      fileSize: file.buffer.length,
      fileChecksum: createHash('sha256').update(file.buffer).digest('hex'),
      storageKey: uploadUrlPath(filename, workspaceId),
    };
  }

  /** 内存上传无需清理；保留统一调用面，避免校验分支遗漏。 */
  async discard(_file: MemoryPluginFile): Promise<void> {
    // multer memoryStorage：请求结束即由 GC 回收。
  }

  /** Worker 下载插件文件；强制校验存储键归属当前空间。 */
  async read(storageKey: string, workspaceId: string): Promise<Buffer> {
    const relative = uploadRelativePathOf(storageKey);
    const expectedPrefix = `${UPLOAD_WORKSPACES_SEGMENT}/${uploadWorkspaceSegment(workspaceId)}/`;
    if (!relative || !relative.startsWith(expectedPrefix)) {
      throw new ForbiddenException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
        message: '插件文件不属于当前工作空间',
      });
    }
    const root = resolve(resolveUploadDir());
    const target = resolve(root, relative);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
        message: '插件文件路径非法',
      });
    }
    try {
      return await fsp.readFile(target);
    } catch {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_NOT_FOUND,
        message: '插件文件已丢失，请重新上传',
      });
    }
  }

  /** 删除旧版本文件；失败不阻断数据库状态，由运维清理孤儿文件。 */
  async remove(storageKey: string | null, workspaceId: string): Promise<void> {
    if (!storageKey) return;
    const relative = uploadRelativePathOf(storageKey);
    const expectedPrefix = `${UPLOAD_WORKSPACES_SEGMENT}/${uploadWorkspaceSegment(workspaceId)}/`;
    if (!relative || !relative.startsWith(expectedPrefix)) return;
    const root = resolve(resolveUploadDir());
    const target = resolve(root, relative);
    if (target !== root && target.startsWith(`${root}${sep}`)) {
      await fsp.rm(target, { force: true }).catch(() => undefined);
    }
  }
}
