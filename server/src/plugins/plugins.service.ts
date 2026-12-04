import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { tenantUniqueWhere } from '../common/tenant/tenant-unique';
import { getTenantContext } from '../common/tenant/tenant-context';
import {
  TENANT_ERRORS,
  TENANT_WORKSPACE_ID,
} from '../common/tenant/tenant.constants';
import { PrismaService } from '../prisma/prisma.service';
import { WORKER_ERRORS, WORKER_STATUS } from '../workers/workers.constants';
import {
  PluginFileService,
  type MemoryPluginFile,
} from './plugin-file.service';
import {
  WORKER_COMMAND_TYPES,
  WorkersService,
  type WorkerCommandType,
} from '../workers/workers.service';
import { CreatePluginDto } from './dto/create-plugin.dto';
import { UpdatePluginDto } from './dto/update-plugin.dto';
import { QueryPluginsDto } from './dto/query-plugins.dto';
import { normalizePluginSource } from './plugin-source';
import { PLUGIN_ERRORS } from './plugins.constants';

const PLUGIN_ID_PREFIX = 'plg';

const ADMIN_INCLUDE = {
  workerStates: {
    include: {
      worker: { select: { id: true, name: true, status: true } },
    },
  },
} satisfies Prisma.PluginInclude;

type PluginRow = Prisma.PluginGetPayload<{ include: typeof ADMIN_INCLUDE }>;

@Injectable()
export class PluginsService implements OnModuleInit {
  private readonly logger = new Logger(PluginsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly workersService: WorkersService,
    private readonly files: PluginFileService,
  ) {}

  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.plugin, PLUGIN_ID_PREFIX, this.idGen);
  }

  async findAll(query: QueryPluginsDto = {}) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where: Prisma.PluginWhereInput = {
      name: query.name ? { contains: query.name } : undefined,
      sourceType: query.sourceType,
      enabled: query.enabled,
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.plugin.count({ where }),
      this.prisma.plugin.findMany({
        where,
        include: ADMIN_INCLUDE,
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return {
      items: rows.map((row) => this.toAdminView(row)),
      total,
      page,
      pageSize,
    };
  }

  async findOne(id: string) {
    const row = await this.prisma.plugin.findUnique({
      where: { id },
      include: ADMIN_INCLUDE,
    });
    if (!row) this.throwNotFound(id);
    return this.toAdminView(row);
  }

  async create(
    dto: CreatePluginDto,
    file: MemoryPluginFile | undefined,
    userId: string,
  ) {
    let source: ReturnType<typeof normalizePluginSource>;
    try {
      this.assertWritable();
      source = normalizePluginSource(dto.sourceType, dto.sourceSpec);
      if ((source.sourceType === 'file') !== Boolean(file)) {
        throw new BadRequestException({
          code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
          message:
            source.sourceType === 'file'
              ? '文件来源必须上传 .ts/.js/.zip 插件文件'
              : 'npm/Git 来源不能同时上传文件',
        });
      }
      await this.assertNameAvailable(dto.name);
    } catch (err) {
      if (file) await this.files.discard(file);
      throw err;
    }

    let workspaceId: string;
    try {
      workspaceId = this.currentWorkspaceId();
    } catch (err) {
      if (file) await this.files.discard(file);
      throw err;
    }
    const fileMeta = file ? await this.files.save(file, workspaceId) : null;
    try {
      const row = await this.prisma.plugin.create({
        data: {
          id: await this.idGen.nextId(PLUGIN_ID_PREFIX),
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          sourceType: source.sourceType,
          sourceSpec: source.sourceSpec,
          options: dto.options as Prisma.InputJsonValue | undefined,
          enabled: dto.enabled ?? true,
          fileName: fileMeta?.fileName,
          fileSize: fileMeta?.fileSize,
          fileChecksum: fileMeta?.fileChecksum,
          storageKey: fileMeta?.storageKey,
          createdBy: userId,
        },
        include: ADMIN_INCLUDE,
      });
      await this.seedPendingWorkerStates(row.id, workspaceId);
      await this.broadcastReloadConfig();
      return this.toAdminView((await this.getAdminRow(row.id)) ?? row);
    } catch (err) {
      if (fileMeta) await this.files.remove(fileMeta.storageKey, workspaceId);
      this.rethrowUniqueName(err);
    }
  }

  async update(id: string, dto: UpdatePluginDto) {
    this.assertWritable();
    const existing = await this.prisma.plugin.findUnique({ where: { id } });
    if (!existing) this.throwNotFound(id);
    if (dto.name !== undefined) await this.assertNameAvailable(dto.name, id);

    let sourceSpec: string | null | undefined;
    if (dto.sourceSpec !== undefined) {
      if (existing.sourceType === 'file') {
        throw new BadRequestException({
          code: PLUGIN_ERRORS.PLUGIN_SOURCE_INVALID,
          message: '文件插件请使用 POST /plugins/:id/file 替换文件',
        });
      }
      sourceSpec = normalizePluginSource(
        existing.sourceType as 'npm' | 'git',
        dto.sourceSpec,
      ).sourceSpec;
    }

    let row: PluginRow;
    try {
      row = await this.prisma.plugin.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description.trim() || null }
            : {}),
          ...(sourceSpec !== undefined ? { sourceSpec } : {}),
          ...(dto.options !== undefined
            ? { options: dto.options as Prisma.InputJsonValue }
            : {}),
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        },
        include: ADMIN_INCLUDE,
      });
    } catch (err) {
      this.rethrowUniqueName(err);
    }
    await this.markWorkerStatesPending(row.id);
    await this.broadcastReloadConfig();
    return this.toAdminView((await this.getAdminRow(row.id)) ?? row);
  }

  async replaceFile(id: string, file: MemoryPluginFile | undefined) {
    this.assertWritable();
    const existing = await this.prisma.plugin.findUnique({ where: { id } });
    if (!existing) this.throwNotFound(id);
    if (existing.sourceType !== 'file' || !file) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_INVALID,
        message: '仅文件来源插件可以通过该接口替换文件',
      });
    }
    const workspaceId = this.currentWorkspaceId();
    const fileMeta = await this.files.save(file, workspaceId);
    try {
      const row = await this.prisma.plugin.update({
        where: { id },
        data: {
          fileName: fileMeta.fileName,
          fileSize: fileMeta.fileSize,
          fileChecksum: fileMeta.fileChecksum,
          storageKey: fileMeta.storageKey,
        },
        include: ADMIN_INCLUDE,
      });
      await this.files.remove(existing.storageKey, workspaceId);
      await this.markWorkerStatesPending(row.id);
      await this.broadcastReloadConfig();
      return this.toAdminView((await this.getAdminRow(row.id)) ?? row);
    } catch (err) {
      await this.files.remove(fileMeta.storageKey, workspaceId);
      throw err;
    }
  }

  async remove(id: string) {
    this.assertWritable();
    const existing = await this.prisma.plugin.findUnique({ where: { id } });
    if (!existing) this.throwNotFound(id);
    const workspaceId = this.currentWorkspaceId();
    await this.prisma.plugin.delete({ where: { id } });
    await this.files.remove(existing.storageKey, workspaceId);
    await this.broadcastReloadConfig();
    return { id, deleted: true };
  }

  /** Worker 拉取当前空间的全部插件（含停用项，供对账移除/停用）。 */
  async listForWorker(workerId: string, workerSpaceId?: string) {
    const worker = await this.requireWorker(workerId, workerSpaceId);
    const rows = await this.prisma.plugin.findMany({
      where: { workspaceId: worker.workspaceId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        description: true,
        sourceType: true,
        sourceSpec: true,
        options: true,
        enabled: true,
        fileName: true,
        fileSize: true,
        fileChecksum: true,
        updatedAt: true,
      },
    });
    return {
      workerId,
      items: rows.map((row) => ({
        ...row,
        fileDownloadPath:
          row.sourceType === 'file'
            ? `/api/v1/worker/plugins/${row.id}/file`
            : null,
      })),
    };
  }

  async readFileForWorker(
    workerId: string,
    pluginId: string,
    workerSpaceId?: string,
  ) {
    const worker = await this.requireWorker(workerId, workerSpaceId);
    const plugin = await this.prisma.plugin.findFirst({
      where: { id: pluginId, workspaceId: worker.workspaceId },
      select: { fileName: true, storageKey: true, sourceType: true },
    });
    if (!plugin || plugin.sourceType !== 'file' || !plugin.storageKey) {
      throw new NotFoundException({
        code: PLUGIN_ERRORS.PLUGIN_FILE_NOT_FOUND,
        message: '插件文件不存在',
      });
    }
    const buffer = await this.files.read(plugin.storageKey, worker.workspaceId);
    return { fileName: plugin.fileName ?? 'plugin.zip', buffer };
  }

  async requestCheck(id: string) {
    this.assertWritable();
    const plugin = await this.requireManageablePlugin(id);
    if (plugin.sourceType === 'file') {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_OPERATION_UNSUPPORTED,
        message: '文件插件没有可检查的包更新',
      });
    }
    await this.markWorkerStatesPending(id, 'pending');
    const workers = await this.broadcastPluginCommand(
      WORKER_COMMAND_TYPES.PLUGIN_CHECK,
      id,
    );
    return { id, command: 'plugin-check', workers };
  }

  async requestUpdate(id: string) {
    this.assertWritable();
    const plugin = await this.requireManageablePlugin(id);
    if (plugin.sourceType === 'file') {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_OPERATION_UNSUPPORTED,
        message: '文件插件请直接上传新版本',
      });
    }
    await this.markWorkerStatesPending(id, 'installing');
    const workers = await this.broadcastPluginCommand(
      WORKER_COMMAND_TYPES.PLUGIN_UPDATE,
      id,
    );
    return { id, command: 'plugin-update', workers };
  }

  private async requireManageablePlugin(id: string) {
    const plugin = await this.prisma.plugin.findUnique({ where: { id } });
    if (!plugin) this.throwNotFound(id);
    return plugin;
  }

  private async requireWorker(workerId: string, workerSpaceId?: string) {
    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: { id: true, workspaceId: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: PLUGIN_ERRORS.PLUGIN_WORKER_NOT_FOUND,
        message: 'Worker 不存在',
      });
    }
    if (workerSpaceId) {
      if (worker.workspaceId !== workerSpaceId) {
        throw new ForbiddenException({
          code: WORKER_ERRORS.WORKER_WORKSPACE_MISMATCH,
          message: 'Worker Token 与目标 Worker 所属空间不一致',
        });
      }
    } else if (worker.workspaceId !== TENANT_WORKSPACE_ID.DEFAULT) {
      // 全局共享 Token 只保留给旧单租户默认空间；多租户必须使用空间 Token。
      throw new ForbiddenException({
        code: WORKER_ERRORS.WORKER_WORKSPACE_MISMATCH,
        message: '非默认空间 Worker 必须使用空间 Token 拉取插件',
      });
    }
    return worker;
  }

  private async assertNameAvailable(
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const normalized = name.trim();
    if (!normalized) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_SOURCE_INVALID,
        message: '插件名称不能为空',
      });
    }
    // 复合唯一键只能用于 findUnique；findFirst 的 where 不接受 workspaceId_name。
    const hit = await this.prisma.plugin.findUnique({
      where: tenantUniqueWhere('Plugin', { name: normalized }),
      select: { id: true },
    });
    if (hit && hit.id !== exceptId) {
      throw new ConflictException({
        code: PLUGIN_ERRORS.PLUGIN_NAME_EXISTS,
        message: `插件名称已存在：${normalized}`,
      });
    }
  }

  private async seedPendingWorkerStates(
    pluginId: string,
    workspaceId: string,
  ): Promise<void> {
    try {
      const workerIds = await this.onlineOpencodeWorkerIds(workspaceId);
      if (workerIds.length === 0) return;
      await this.prisma.pluginWorkerState.createMany({
        data: workerIds.map((workerId) => ({
          pluginId,
          workerId,
          status: 'pending',
        })),
        skipDuplicates: true,
      });
    } catch (err) {
      this.logger.warn(
        `插件 ${pluginId} 初始化 Worker 状态失败: ${String(err)}`,
      );
    }
  }

  private async onlineOpencodeWorkerIds(
    workspaceId?: string,
  ): Promise<string[]> {
    const workers = await this.prisma.worker.findMany({
      where: {
        ...(workspaceId ? { workspaceId } : {}),
        status: { in: [WORKER_STATUS.ONLINE, WORKER_STATUS.DEGRADED] },
      },
      select: { id: true, capabilities: true },
    });
    return workers
      .filter((worker) => {
        const capabilities = worker.capabilities as {
          engine?: unknown;
          engineCapabilities?: { pluginSync?: unknown };
        } | null;
        // 只有明确上报 pluginSync=true 的新 OpenCode Worker 才接收插件状态/命令；
        // 旧 worker 与 dsh 均跳过，避免滚动发布期出现永久 pending。
        return (
          capabilities?.engine !== 'dsh' &&
          capabilities?.engineCapabilities?.pluginSync === true
        );
      })
      .map((worker) => worker.id);
  }

  private async markWorkerStatesPending(
    pluginId: string,
    status: 'pending' | 'installing' = 'pending',
  ): Promise<void> {
    try {
      const workerIds = await this.onlineOpencodeWorkerIds();
      if (workerIds.length === 0) return;
      const now = new Date();
      await this.prisma.$transaction(
        workerIds.map((workerId) =>
          this.prisma.pluginWorkerState.upsert({
            where: { pluginId_workerId: { pluginId, workerId } },
            create: {
              pluginId,
              workerId,
              status,
              error: null,
              lastSyncAt: now,
            },
            update: { status, error: null, lastSyncAt: now },
          }),
        ),
      );
    } catch (err) {
      this.logger.warn(`插件 ${pluginId} 更新 Worker 状态失败: ${String(err)}`);
    }
  }

  private async broadcastReloadConfig(): Promise<void> {
    try {
      const n = await this.workersService.broadcastCommand({
        type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
        resourceVersion: new Date().toISOString(),
      });
      if (n > 0)
        this.logger.log(`插件变更：已广播 reload-config 到 ${n} 个 worker`);
    } catch (err) {
      this.logger.warn(`插件变更后广播 reload-config 失败: ${String(err)}`);
    }
  }

  private async broadcastPluginCommand(
    type: WorkerCommandType,
    pluginId: string,
  ): Promise<number> {
    let workerIds: string[] = [];
    try {
      workerIds = await this.onlineOpencodeWorkerIds();
      const command = {
        type,
        resourceVersion: new Date().toISOString(),
        payload: { pluginId },
      };
      for (const workerId of workerIds) {
        this.workersService.enqueueCommand(workerId, command);
      }
      return workerIds.length;
    } catch (err) {
      this.logger.warn(`插件命令 ${type} 下发失败: ${String(err)}`);
      if (workerIds.length > 0) {
        await this.prisma.pluginWorkerState
          .updateMany({
            where: { pluginId, workerId: { in: workerIds } },
            data: { status: 'failed', error: '插件命令下发失败，请重试' },
          })
          .catch(() => undefined);
      }
      return 0;
    }
  }

  private assertWritable(): void {
    if (getTenantContext()?.readOnly) {
      throw new ForbiddenException({
        code: TENANT_ERRORS.CROSS_WORKSPACE_WRITE_FORBIDDEN,
        message: '跨空间只读视图不允许修改插件或下发 Worker 命令',
      });
    }
  }

  private currentWorkspaceId(): string {
    // 与 FileStorageService 落盘分区保持一致；admin 请求链路由 TenantContextInterceptor 注入。
    const workspaceId = getTenantContext()?.workspaceId;
    if (!workspaceId) {
      throw new BadRequestException({
        code: PLUGIN_ERRORS.PLUGIN_SOURCE_INVALID,
        message: '缺少工作空间上下文',
      });
    }
    return workspaceId;
  }

  private async getAdminRow(id: string): Promise<PluginRow | null> {
    return this.prisma.plugin.findUnique({
      where: { id },
      include: ADMIN_INCLUDE,
    });
  }

  private toAdminView(row: PluginRow) {
    const { storageKey: _storageKey, ...plugin } = row;
    return {
      ...plugin,
      workerStates: row.workerStates.map((state) => ({
        id: state.pluginId,
        workerId: state.workerId,
        workerName: state.worker.name,
        workerStatus: state.worker.status,
        status: state.status,
        installedVersion: state.installedVersion,
        latestVersion: state.latestVersion,
        updateAvailable: state.updateAvailable,
        error: state.error,
        lastSyncAt: state.lastSyncAt,
      })),
    };
  }

  private rethrowUniqueName(err: unknown): never {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      throw new ConflictException({
        code: PLUGIN_ERRORS.PLUGIN_NAME_EXISTS,
        message: '插件名称已存在',
      });
    }
    throw err;
  }

  private throwNotFound(id: string): never {
    throw new NotFoundException({
      code: PLUGIN_ERRORS.PLUGIN_NOT_FOUND,
      message: `插件不存在：${id}`,
    });
  }
}
