import {
  normalizeWorkerMetricsSnapshot,
  parseStoredMetrics,
  resolveWorkerMetricsRange,
} from './worker-metric-catalog';

describe('worker-metric-catalog', () => {
  it('normalizeWorkerMetricsSnapshot：宽松归一，非法键/值逐项丢弃，未知合法键保留', () => {
    const normalized = normalizeWorkerMetricsSnapshot({
      scope: 'container',
      values: {
        cpu_usage_ratio: 1.7,
        memory_total_bytes: 1024,
        disk_read_bytes_per_second: -5,
        bogus_key: 'x',
        BadKey: 1,
        future_metric: 42,
      },
      sampleIntervalMs: 10000,
    });
    expect(normalized).toEqual({
      scope: 'container',
      sampleIntervalMs: 10000,
      metrics: {
        cpu_usage_ratio: 1,
        memory_total_bytes: 1024,
        future_metric: 42,
      },
    });
  });

  it('normalizeWorkerMetricsSnapshot：顶层非法返回 null（调用方跳过落库）', () => {
    expect(normalizeWorkerMetricsSnapshot(undefined)).toBeNull();
    expect(
      normalizeWorkerMetricsSnapshot({ scope: 'weird', values: {} }),
    ).toBeNull();
    expect(
      normalizeWorkerMetricsSnapshot({ scope: 'host', values: [] }),
    ).toBeNull();
    expect(normalizeWorkerMetricsSnapshot({ scope: 'host' })).toBeNull();
  });

  it('parseStoredMetrics：支持对象/JSON 字符串并剔除非有限值', () => {
    expect(parseStoredMetrics('{"cpu_usage_ratio":0.5,"x":"bad"}')).toEqual({
      cpu_usage_ratio: 0.5,
    });
    expect(parseStoredMetrics('not-json')).toEqual({});
    expect(parseStoredMetrics({ a: 1, b: null })).toEqual({ a: 1 });
  });

  it('resolveWorkerMetricsRange：默认 1h，非法返回 null', () => {
    expect(resolveWorkerMetricsRange(undefined)).toMatchObject({
      range: '1h',
      stepMs: 10000,
    });
    expect(resolveWorkerMetricsRange('24h')).toMatchObject({
      range: '24h',
      stepMs: 300000,
    });
    expect(resolveWorkerMetricsRange('30d')).toBeNull();
  });
});
