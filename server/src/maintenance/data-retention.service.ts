import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type RetentionTableName =
  | 'audit_logs'
  | 'notification_deliveries'
  | 'message_deliveries'
  | 'notifications';

interface RetentionTableConfig {
  name: RetentionTableName;
  retentionDays: number;
  findIds: (cutoff: Date, take: number) => Promise<Array<{ id: string }>>;
  deleteByIds: (ids: string[]) => Promise<number>;
  count: (cutoff: Date) => Promise<number>;
}

export interface DataRetentionRunResult {
  table: RetentionTableName;
  cutoff: string;
  deleted: number;
  batches: number;
  dryRun: boolean;
  skipped?: string;
}

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 5000;

const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 180;
const DEFAULT_NOTIFICATION_DELIVERY_RETENTION_DAYS = 90;
const DEFAULT_MESSAGE_DELIVERY_RETENTION_DAYS = 90;
const DEFAULT_NOTIFICATION_READ_RETENTION_DAYS = 90;

function parseBooleanEnv(
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined || value === '') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseIntEnv(
  value: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return defaultValue;
  const int = Math.floor(raw);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

/**
 * Periodic pruning for tables that do not have their own retention job.
 *
 * Safety defaults favor keeping data: invalid config falls back to defaults,
 * dry-run is supported, and per-table failures do not stop the rest of the run.
 */
@Injectable()
export class DataRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DataRetentionService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    if (!this.enabled()) {
      this.logger.log(
        'Data retention maintenance disabled (DATA_RETENTION_ENABLED=false)',
      );
      return;
    }
    const intervalMs = this.intervalMs();
    if (intervalMs <= 0) {
      this.logger.log(
        'Data retention maintenance disabled (DATA_RETENTION_INTERVAL_MS<=0)',
      );
      return;
    }
    this.timer = setInterval(() => {
      void this.runOnce().catch((err: unknown) => {
        this.logger.warn(
          `Data retention run failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, intervalMs);
    this.timer.unref?.();
    this.logger.log(
      `Data retention maintenance scheduled (intervalMs=${intervalMs}, dryRun=${this.dryRun()}, batchSize=${this.batchSize()})`,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Run one retention pass. Safe to call from tests. */
  async runOnce(now = new Date()): Promise<DataRetentionRunResult[]> {
    if (!this.enabled()) {
      return [];
    }
    if (this.inFlight) {
      this.logger.warn(
        'Data retention run skipped: previous run still in flight',
      );
      return [];
    }

    this.inFlight = true;
    const startedAt = Date.now();
    const dryRun = this.dryRun();
    const batchSize = this.batchSize();
    const tables = this.tableConfigs();
    const results: DataRetentionRunResult[] = [];

    this.logger.log(
      `Data retention run started (dryRun=${dryRun}, batchSize=${batchSize}, tables=${tables
        .map((t) => t.name)
        .join(',')})`,
    );

    try {
      for (const table of tables) {
        const cutoff = new Date(
          now.getTime() - table.retentionDays * 24 * 60 * 60 * 1000,
        );
        try {
          const result = await this.pruneTable(
            table,
            cutoff,
            batchSize,
            dryRun,
          );
          results.push(result);
          this.logger.log(
            `Data retention table=${table.name} cutoff=${result.cutoff} dryRun=${dryRun} ${dryRun ? 'dryRunCount' : 'deleted'}=${result.deleted} batches=${result.batches}`,
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(
            `Data retention table=${table.name} cutoff=${cutoff.toISOString()} failed: ${message}`,
          );
          results.push({
            table: table.name,
            cutoff: cutoff.toISOString(),
            deleted: 0,
            batches: 0,
            dryRun,
            skipped: message,
          });
        }
      }
    } finally {
      this.inFlight = false;
    }

    const totalDeleted = results.reduce((sum, r) => sum + r.deleted, 0);
    this.logger.log(
      `Data retention run finished (dryRun=${dryRun}, durationMs=${Date.now() - startedAt}, total${dryRun ? 'DryRunCount' : 'Deleted'}=${totalDeleted})`,
    );
    return results;
  }

  private async pruneTable(
    table: RetentionTableConfig,
    cutoff: Date,
    batchSize: number,
    dryRun: boolean,
  ): Promise<DataRetentionRunResult> {
    if (dryRun) {
      const count = await table.count(cutoff);
      return {
        table: table.name,
        cutoff: cutoff.toISOString(),
        deleted: count,
        batches: count > 0 ? 1 : 0,
        dryRun: true,
      };
    }

    let deleted = 0;
    let batches = 0;
    for (;;) {
      const rows = await table.findIds(cutoff, batchSize);
      if (rows.length === 0) break;
      batches += 1;
      const count = await table.deleteByIds(rows.map((r) => r.id));
      deleted += count;
      if (rows.length < batchSize) break;
    }

    return {
      table: table.name,
      cutoff: cutoff.toISOString(),
      deleted,
      batches,
      dryRun: false,
    };
  }

  private tableConfigs(): RetentionTableConfig[] {
    return [
      {
        name: 'audit_logs',
        retentionDays: this.days(
          process.env.AUDIT_LOG_RETENTION_DAYS,
          DEFAULT_AUDIT_LOG_RETENTION_DAYS,
        ),
        findIds: (cutoff: Date, take: number) =>
          this.prisma.auditLog.findMany({
            where: { createdAt: { lt: cutoff } },
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take,
          }),
        deleteByIds: async (ids: string[]) =>
          (
            await this.prisma.auditLog.deleteMany({
              where: { id: { in: ids } },
            })
          ).count,
        count: (cutoff: Date) =>
          this.prisma.auditLog.count({ where: { createdAt: { lt: cutoff } } }),
      },
      {
        name: 'notification_deliveries',
        retentionDays: this.days(
          process.env.NOTIFICATION_DELIVERY_RETENTION_DAYS,
          DEFAULT_NOTIFICATION_DELIVERY_RETENTION_DAYS,
        ),
        findIds: (cutoff: Date, take: number) =>
          this.prisma.notificationDelivery.findMany({
            where: { createdAt: { lt: cutoff } },
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take,
          }),
        deleteByIds: async (ids: string[]) =>
          (
            await this.prisma.notificationDelivery.deleteMany({
              where: { id: { in: ids } },
            })
          ).count,
        count: (cutoff: Date) =>
          this.prisma.notificationDelivery.count({
            where: { createdAt: { lt: cutoff } },
          }),
      },
      {
        name: 'message_deliveries',
        retentionDays: this.days(
          process.env.MESSAGE_DELIVERY_RETENTION_DAYS,
          DEFAULT_MESSAGE_DELIVERY_RETENTION_DAYS,
        ),
        findIds: (cutoff: Date, take: number) =>
          this.prisma.messageDelivery.findMany({
            where: { createdAt: { lt: cutoff } },
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take,
          }),
        deleteByIds: async (ids: string[]) =>
          (
            await this.prisma.messageDelivery.deleteMany({
              where: { id: { in: ids } },
            })
          ).count,
        count: (cutoff: Date) =>
          this.prisma.messageDelivery.count({
            where: { createdAt: { lt: cutoff } },
          }),
      },
      {
        name: 'notifications',
        retentionDays: this.days(
          process.env.NOTIFICATION_READ_RETENTION_DAYS,
          DEFAULT_NOTIFICATION_READ_RETENTION_DAYS,
        ),
        findIds: (cutoff: Date, take: number) =>
          this.prisma.notification.findMany({
            where: { createdAt: { lt: cutoff }, readAt: { not: null } },
            select: { id: true },
            orderBy: { createdAt: 'asc' },
            take,
          }),
        deleteByIds: async (ids: string[]) =>
          (
            await this.prisma.notification.deleteMany({
              where: { id: { in: ids } },
            })
          ).count,
        count: (cutoff: Date) =>
          this.prisma.notification.count({
            where: { createdAt: { lt: cutoff }, readAt: { not: null } },
          }),
      },
    ];
  }

  private enabled(): boolean {
    return parseBooleanEnv(process.env.DATA_RETENTION_ENABLED, true);
  }

  private dryRun(): boolean {
    return parseBooleanEnv(process.env.DATA_RETENTION_DRY_RUN, false);
  }

  private intervalMs(): number {
    const raw = Number(process.env.DATA_RETENTION_INTERVAL_MS);
    if (!Number.isFinite(raw)) return DEFAULT_INTERVAL_MS;
    const int = Math.floor(raw);
    if (int <= 0) return 0;
    return Math.max(60_000, int);
  }

  private batchSize(): number {
    return parseIntEnv(
      process.env.DATA_RETENTION_BATCH_SIZE,
      DEFAULT_BATCH_SIZE,
      1,
      MAX_BATCH_SIZE,
    );
  }

  private days(value: string | undefined, defaultValue: number): number {
    return parseIntEnv(value, defaultValue, 1, 36500);
  }
}

// Keep Prisma type reference available for future typed where extensions.
export type AuditLogWhereInput = Prisma.AuditLogWhereInput;
