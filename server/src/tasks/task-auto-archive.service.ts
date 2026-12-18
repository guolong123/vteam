import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { TASK_STATUS } from '../common/constants/task.constants';
import { TasksService } from './tasks.service';

/** 默认扫描周期：60s。环境变量 TASK_AUTO_ARCHIVE_SCAN_INTERVAL_MS 可覆盖（<=0 关闭周期）。 */
export const TASK_AUTO_ARCHIVE_SCAN_INTERVAL_MS_DEFAULT = 60_000;
/** 单次扫描最多处理的任务数（剩余任务下个周期继续）。 */
const SCAN_BATCH_LIMIT = 100;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 任务自动归档扫描器（系统设置 → 任务自动归档）。
 *
 * 行为：
 * - 每 60s 读取平台配置（PlatformConfigService 带 60s 缓存，保存配置时会主动失效）；
 * - 开关关闭 → 跳过本轮；
 * - 开关开启 → 找出 status=completed 且 completedAt <= now - afterDays 天的任务，
 *   逐条调用 TasksService.systemArchive（actor=system，强制跳过完工预检）；
 * - 单条失败只记日志不阻断其他任务，下轮重试；
 * - 不引入 @nestjs/schedule，沿用仓库仓库原生 setInterval + unref 约定。
 */
@Injectable()
export class TaskAutoArchiveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskAutoArchiveService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly platformConfig: PlatformConfigService,
    private readonly tasksService: TasksService,
  ) {}

  onModuleInit(): void {
    const intervalMs = this.scanIntervalMs();
    if (intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.scanAndArchive().catch((err: unknown) => {
        this.logger.error(
          `[task-auto-archive] 扫描失败: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 执行一轮自动归档扫描（公开给单测/运维脚本调用）。
   * 返回本轮归档成功数与失败数。
   */
  async scanAndArchive(now: Date = new Date()): Promise<{
    archived: number;
    failed: number;
  }> {
    const cfg = await this.platformConfig.getTaskAutoArchiveConfig();
    if (!cfg.enabled) {
      return { archived: 0, failed: 0 };
    }
    const cutoff = new Date(now.getTime() - cfg.afterDays * MS_PER_DAY);
    const rows = await this.prisma.task.findMany({
      where: {
        status: TASK_STATUS.completed,
        completedAt: { not: null, lte: cutoff },
      },
      select: { id: true },
      orderBy: { completedAt: 'asc' },
      take: SCAN_BATCH_LIMIT,
    });
    let archived = 0;
    let failed = 0;
    for (const row of rows ?? []) {
      try {
        await this.tasksService.systemArchive(row.id);
        archived += 1;
      } catch (err: unknown) {
        failed += 1;
        this.logger.warn(
          `[task-auto-archive] 自动归档失败 taskId=${row.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (archived > 0 || failed > 0) {
      this.logger.log(
        `[task-auto-archive] 扫描完成 cutoff=${cutoff.toISOString()} archived=${archived} failed=${failed}`,
      );
    }
    return { archived, failed };
  }

  private scanIntervalMs(): number {
    const raw = process.env.TASK_AUTO_ARCHIVE_SCAN_INTERVAL_MS;
    if (raw === undefined || raw === '') {
      return TASK_AUTO_ARCHIVE_SCAN_INTERVAL_MS_DEFAULT;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : TASK_AUTO_ARCHIVE_SCAN_INTERVAL_MS_DEFAULT;
  }
}
