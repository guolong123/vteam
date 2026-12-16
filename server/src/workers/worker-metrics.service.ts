import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  findWorkerMetricDescriptor,
  parseStoredMetrics,
  resolveWorkerMetricsRange,
  WORKER_METRIC_CATALOG,
  WORKER_METRICS_RANGES,
  type WorkerMetricKey,
  type WorkerMetricsRange,
} from './metrics/worker-metric-catalog';

const DEFAULT_RETENTION_DAYS = 7;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 1000;

export interface WorkerMetricPoint {
  t: string;
  value: number | null;
}

export interface WorkerMetricSeries {
  key: WorkerMetricKey;
  label: string;
  unit: string;
  group: string;
  points: WorkerMetricPoint[];
}

export interface WorkerMetricSummary {
  avg: number | null;
  max: number | null;
}

export interface WorkerMetricsHistoryResponse {
  workerId: string;
  range: WorkerMetricsRange;
  from: string;
  to: string;
  stepMs: number;
  scope: 'host' | 'container' | null;
  series: WorkerMetricSeries[];
  summary: Record<string, WorkerMetricSummary>;
}

interface SampleRow {
  capturedAt: Date;
  scope: string;
  metrics: unknown;
}

/**
 * Worker 历史指标查询 / 目录 / 保留期清理。
 *
 * 存储为「一次心跳一行 JSON 指标袋」，查询按范围做服务端分桶聚合；
 * 指标目录决定返回种类（未知新指标先落库，目录补齐后历史即可见）。
 */
@Injectable()
export class WorkerMetricsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerMetricsService.name);
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.pruneTimer = setInterval(() => {
      void this.pruneExpired().catch((err: unknown) =>
        this.logger.warn(
          `worker 指标保留期清理失败: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  /** GET /workers/metrics/catalog */
  catalog() {
    return {
      metrics: WORKER_METRIC_CATALOG,
      ranges: Object.keys(WORKER_METRICS_RANGES),
    };
  }

  /**
   * GET /workers/:id/metrics?range=1h|6h|24h|7d&metrics=key1,key2
   * 调用方（controller）已确认 worker 存在与权限；此处再按租户范围查询样本。
   */
  async history(
    workerId: string,
    rangeRaw: unknown,
    metricsRaw?: unknown,
  ): Promise<WorkerMetricsHistoryResponse> {
    const spec = resolveWorkerMetricsRange(rangeRaw);
    if (!spec) {
      throw new BadRequestException({
        code: 'WORKER_METRICS_RANGE_INVALID',
        message: `不支持的指标范围：${String(rangeRaw)}（可选 1h / 6h / 24h / 7d）`,
      });
    }
    const requested = this.parseMetricFilter(metricsRaw);
    const to = new Date();
    const from = new Date(to.getTime() - spec.rangeMs);
    const rows = (await this.prisma.workerMetricSample.findMany({
      where: { workerId, capturedAt: { gte: from, lte: to } },
      orderBy: { capturedAt: 'asc' },
      select: { capturedAt: true, scope: true, metrics: true },
    })) as SampleRow[];

    // 桶起点对齐到 step；覆盖整个窗口，空桶保留 null（前端画断档而不是连成连续线）。
    const bucketStart = Math.floor(from.getTime() / spec.stepMs) * spec.stepMs;
    const bucketCount = Math.max(
      1,
      Math.ceil((to.getTime() - bucketStart) / spec.stepMs),
    );
    const keys: string[] = requested ?? WORKER_METRIC_CATALOG.map((d) => d.key);
    const buckets = new Map<string, { sum: number; count: number }[]>();
    for (const key of keys) {
      buckets.set(
        key,
        Array.from({ length: bucketCount }, () => ({ sum: 0, count: 0 })),
      );
    }
    let scope: 'host' | 'container' | null = null;
    for (const row of rows) {
      if (row.scope === 'host' || row.scope === 'container') scope = row.scope;
      const values = parseStoredMetrics(row.metrics);
      const idx = Math.floor(
        (row.capturedAt.getTime() - bucketStart) / spec.stepMs,
      );
      if (idx < 0 || idx >= bucketCount) continue;
      for (const key of keys) {
        const v = values[key];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const bucket = buckets.get(key)![idx];
        bucket.sum += v;
        bucket.count += 1;
      }
    }

    const series: WorkerMetricSeries[] = [];
    const summary: Record<string, WorkerMetricSummary> = {};
    for (const key of keys) {
      const desc = findWorkerMetricDescriptor(key);
      if (!desc) continue;
      const bucketList = buckets.get(key)!;
      let nonNull = 0;
      let totalSum = 0;
      let max: number | null = null;
      const points: WorkerMetricPoint[] = bucketList.map((b, i) => {
        const t = new Date(bucketStart + i * spec.stepMs).toISOString();
        const value = b.count > 0 ? b.sum / b.count : null;
        if (value !== null) {
          nonNull += 1;
          totalSum += value;
          if (max === null || value > max) max = value;
        }
        return { t, value };
      });
      if (nonNull === 0) continue;
      series.push({
        key: desc.key,
        label: desc.label,
        unit: desc.unit,
        group: desc.group,
        points,
      });
      summary[desc.key] = {
        avg: totalSum / nonNull,
        max,
      };
    }

    return {
      workerId,
      range: spec.range,
      from: from.toISOString(),
      to: to.toISOString(),
      stepMs: spec.stepMs,
      scope,
      series,
      summary,
    };
  }

  private parseMetricFilter(raw: unknown): string[] | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const keys = [
      ...new Set(
        raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    ].filter((key) => findWorkerMetricDescriptor(key) !== undefined);
    return keys.length > 0 ? keys : null;
  }

  /** 清理超过保留期的样本（分批删除，避免长事务锁表）。 */
  async pruneExpired(now = new Date()): Promise<number> {
    const rawDays = Number(process.env.WORKER_METRICS_RETENTION_DAYS);
    const days =
      Number.isFinite(rawDays) && rawDays > 0
        ? rawDays
        : DEFAULT_RETENTION_DAYS;
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    let deleted = 0;
    for (;;) {
      const rows = await this.prisma.workerMetricSample.findMany({
        where: { capturedAt: { lt: cutoff } },
        select: { id: true },
        take: PRUNE_BATCH_SIZE,
      });
      if (rows.length === 0) break;
      const res = await this.prisma.workerMetricSample.deleteMany({
        where: { id: { in: rows.map((r) => r.id) } },
      });
      deleted += res.count;
      if (rows.length < PRUNE_BATCH_SIZE) break;
    }
    return deleted;
  }
}

// 保留 Prisma 类型引用，便于测试/后续扩展显式构造 where 条件时类型对齐。
export type WorkerMetricSampleWhere = Prisma.WorkerMetricSampleWhereInput;
