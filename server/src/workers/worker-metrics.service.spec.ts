import { BadRequestException } from '@nestjs/common';
import { WorkerMetricsService } from './worker-metrics.service';

describe('WorkerMetricsService', () => {
  const makeService = () => {
    const prisma = {
      workerMetricSample: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },
    };
    const service = new WorkerMetricsService(prisma as never);
    return { service, prisma };
  };

  it('history：按范围分桶取平均，空桶保留 null，未知指标过滤', async () => {
    const { service, prisma } = makeService();
    const fixedDate = new Date('2026-12-16T10:00:00.000Z');
    const fixedNow = fixedDate.getTime();
    jest.useFakeTimers();
    jest.setSystemTime(fixedDate);
    try {
      prisma.workerMetricSample.findMany.mockResolvedValue([
        {
          capturedAt: new Date(fixedNow - 25_000),
          scope: 'container',
          metrics: JSON.stringify({
            cpu_usage_ratio: 0.2,
            memory_used_bytes: 100,
          }),
        },
        {
          capturedAt: new Date(fixedNow - 21_000),
          scope: 'container',
          metrics: { cpu_usage_ratio: 0.4, memory_used_bytes: 300 },
        },
        {
          capturedAt: new Date(fixedNow - 5_000),
          scope: 'container',
          metrics: { cpu_usage_ratio: 0.8 },
        },
      ]);

      const res = await service.history(
        'w_1',
        '1h',
        'cpu_usage_ratio,unknown_key',
      );
      expect(res.scope).toBe('container');
      expect(res.stepMs).toBe(10_000);
      expect(res.series).toHaveLength(1);
      const cpu = res.series[0];
      expect(cpu.key).toBe('cpu_usage_ratio');
      expect(cpu.points.length).toBeGreaterThanOrEqual(360);
      // 最后两个非空桶：-30s 桶均值 (0.2+0.4)/2=0.3；-10s 桶 0.8
      const nonNull = cpu.points.filter((p) => p.value !== null);
      expect(nonNull).toHaveLength(2);
      expect(nonNull[0].value).toBeCloseTo(0.3, 5);
      expect(nonNull[1].value).toBeCloseTo(0.8, 5);
      expect(res.summary.cpu_usage_ratio.avg).toBeCloseTo(0.55, 5);
      expect(res.summary.cpu_usage_ratio.max).toBe(0.8);
      expect(prisma.workerMetricSample.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId: 'w_1' }),
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('history：无样本返回空 series；非法 range 400', async () => {
    const { service, prisma } = makeService();
    prisma.workerMetricSample.findMany.mockResolvedValue([]);
    const res = await service.history('w_1', undefined, undefined);
    expect(res.series).toEqual([]);
    expect(res.summary).toEqual({});
    await expect(service.history('w_1', '30d')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('catalog 返回指标目录与范围', () => {
    const { service } = makeService();
    const catalog = service.catalog();
    expect(catalog.metrics.some((m) => m.key === 'cpu_usage_ratio')).toBe(true);
    expect(catalog.ranges).toEqual(['1h', '6h', '24h', '7d']);
  });

  it('pruneExpired 分批删除超过保留期样本', async () => {
    const { service, prisma } = makeService();
    const old = process.env.WORKER_METRICS_RETENTION_DAYS;
    process.env.WORKER_METRICS_RETENTION_DAYS = '3';
    try {
      prisma.workerMetricSample.findMany
        .mockResolvedValueOnce([{ id: 1n }, { id: 2n }])
        .mockResolvedValueOnce([]);
      prisma.workerMetricSample.deleteMany.mockResolvedValue({ count: 2 });
      const deleted = await service.pruneExpired(
        new Date('2026-12-16T00:00:00Z'),
      );
      expect(deleted).toBe(2);
      const where = prisma.workerMetricSample.findMany.mock.calls[0][0].where;
      expect(where.capturedAt.lt).toEqual(new Date('2026-12-13T00:00:00Z'));
      expect(prisma.workerMetricSample.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [1n, 2n] } },
      });
    } finally {
      if (old === undefined) delete process.env.WORKER_METRICS_RETENTION_DAYS;
      else process.env.WORKER_METRICS_RETENTION_DAYS = old;
    }
  });
});
