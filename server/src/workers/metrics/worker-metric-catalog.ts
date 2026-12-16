/**
 * Worker 资源指标目录（服务端单一事实来源，与 worker 采集键对齐）。
 *
 * - 键名是心跳 `metrics.values` 与历史查询的稳定契约；
 * - 新增指标：worker 侧采集 + 两侧目录登记（服务端目录不要求表结构变更）；
 * - 名称/单位/描述用于 Web 监控面板与 `GET /workers/metrics/catalog`。
 */

export type WorkerMetricKey =
  | 'cpu_usage_ratio'
  | 'cpu_capacity_cores'
  | 'memory_used_bytes'
  | 'memory_total_bytes'
  | 'memory_used_ratio'
  | 'swap_used_bytes'
  | 'swap_total_bytes'
  | 'load1'
  | 'load5'
  | 'load15'
  | 'disk_read_bytes_per_second'
  | 'disk_write_bytes_per_second'
  | 'disk_read_iops'
  | 'disk_write_iops'
  | 'filesystem_used_bytes'
  | 'filesystem_total_bytes'
  | 'network_receive_bytes_per_second'
  | 'network_transmit_bytes_per_second';

export interface WorkerMetricDescriptor {
  key: WorkerMetricKey;
  label: string;
  /** 图表/展示口径单位（前端按此格式化） */
  unit: 'ratio' | 'cores' | 'bytes' | 'bytes_per_second' | 'iops' | 'number';
  /** 对应 Prometheus 指标名（worker /metrics 暴露，供对照/文档） */
  promName: string;
  description: string;
  /** 当前面板分组（cpu / memory / disk / system） */
  group: 'cpu' | 'memory' | 'disk' | 'system';
}

export const WORKER_METRIC_CATALOG: readonly WorkerMetricDescriptor[] = [
  {
    key: 'cpu_usage_ratio',
    label: 'CPU 使用率',
    unit: 'ratio',
    promName: 'vteam_worker_cpu_usage_ratio',
    description: '按可用算力归一（容器按 CPU quota，宿主机按核数），0-1',
    group: 'cpu',
  },
  {
    key: 'cpu_capacity_cores',
    label: 'CPU 可用核数',
    unit: 'cores',
    promName: 'vteam_worker_cpu_capacity_cores',
    description: '容器 CPU quota 折算核数或宿主机逻辑核数',
    group: 'cpu',
  },
  {
    key: 'load1',
    label: '负载（1m）',
    unit: 'number',
    promName: 'vteam_worker_load1',
    description: '整机口径 1 分钟平均负载（容器口径不上报）',
    group: 'cpu',
  },
  {
    key: 'load5',
    label: '负载（5m）',
    unit: 'number',
    promName: 'vteam_worker_load5',
    description: '整机口径 5 分钟平均负载（容器口径不上报）',
    group: 'cpu',
  },
  {
    key: 'load15',
    label: '负载（15m）',
    unit: 'number',
    promName: 'vteam_worker_load15',
    description: '整机口径 15 分钟平均负载（容器口径不上报）',
    group: 'cpu',
  },
  {
    key: 'memory_used_bytes',
    label: '已用内存',
    unit: 'bytes',
    promName: 'vteam_worker_memory_used_bytes',
    description: '容器 memory.current 或宿主机 MemTotal - MemAvailable',
    group: 'memory',
  },
  {
    key: 'memory_total_bytes',
    label: '内存总量',
    unit: 'bytes',
    promName: 'vteam_worker_memory_total_bytes',
    description: '容器 memory.max（无限制回退宿主机总量）或宿主机 MemTotal',
    group: 'memory',
  },
  {
    key: 'memory_used_ratio',
    label: '内存使用率',
    unit: 'ratio',
    promName: 'vteam_worker_memory_used_ratio',
    description: '已用内存 / 内存总量，0-1',
    group: 'memory',
  },
  {
    key: 'swap_used_bytes',
    label: '已用 Swap',
    unit: 'bytes',
    promName: 'vteam_worker_swap_used_bytes',
    description: 'Swap 已用字节数（平台不支持时缺席）',
    group: 'memory',
  },
  {
    key: 'swap_total_bytes',
    label: 'Swap 总量',
    unit: 'bytes',
    promName: 'vteam_worker_swap_total_bytes',
    description: 'Swap 总量（无限制或平台不支持时缺席）',
    group: 'memory',
  },
  {
    key: 'disk_read_bytes_per_second',
    label: '磁盘读取速率',
    unit: 'bytes_per_second',
    promName: 'vteam_worker_disk_read_bytes_per_second',
    description: '最近采样周期内磁盘读取字节/秒',
    group: 'disk',
  },
  {
    key: 'disk_write_bytes_per_second',
    label: '磁盘写入速率',
    unit: 'bytes_per_second',
    promName: 'vteam_worker_disk_write_bytes_per_second',
    description: '最近采样周期内磁盘写入字节/秒',
    group: 'disk',
  },
  {
    key: 'disk_read_iops',
    label: '磁盘读 IOPS',
    unit: 'iops',
    promName: 'vteam_worker_disk_read_iops',
    description: '最近采样周期内磁盘读请求/秒',
    group: 'disk',
  },
  {
    key: 'disk_write_iops',
    label: '磁盘写 IOPS',
    unit: 'iops',
    promName: 'vteam_worker_disk_write_iops',
    description: '最近采样周期内磁盘写请求/秒',
    group: 'disk',
  },
  {
    key: 'filesystem_used_bytes',
    label: '磁盘已用容量',
    unit: 'bytes',
    promName: 'vteam_worker_filesystem_used_bytes',
    description: 'worker 工作目录所在文件系统已用字节数',
    group: 'disk',
  },
  {
    key: 'filesystem_total_bytes',
    label: '磁盘总容量',
    unit: 'bytes',
    promName: 'vteam_worker_filesystem_total_bytes',
    description: 'worker 工作目录所在文件系统总字节数',
    group: 'disk',
  },
  {
    key: 'network_receive_bytes_per_second',
    label: '网络接收速率',
    unit: 'bytes_per_second',
    promName: 'vteam_worker_network_receive_bytes_per_second',
    description: '最近采样周期内网络接收字节/秒（非 lo）',
    group: 'system',
  },
  {
    key: 'network_transmit_bytes_per_second',
    label: '网络发送速率',
    unit: 'bytes_per_second',
    promName: 'vteam_worker_network_transmit_bytes_per_second',
    description: '最近采样周期内网络发送字节/秒（非 lo）',
    group: 'system',
  },
] as const;

const CATALOG_BY_KEY = new Map(WORKER_METRIC_CATALOG.map((d) => [d.key, d]));

export const WORKER_METRIC_MAX_KEYS = 128;
const METRIC_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const RATIO_KEYS = new Set<string>([
  'cpu_usage_ratio',
  'memory_used_ratio',
  'disk_usage_ratio',
]);
const NON_NEGATIVE_KEYS = new Set<string>([
  ...WORKER_METRIC_CATALOG.map((d) => d.key as string),
]);

export interface NormalizedWorkerMetricsSnapshot {
  scope: 'host' | 'container';
  metrics: Record<string, number>;
  sampleIntervalMs?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * 心跳 metrics 宽松归一：
 * - 任何非法/缺失直接返回 null（调用方跳过落库，**绝不影响心跳成功**）；
 * - 单个非法指标键/值只丢弃该键，不整条丢弃（新 worker + 旧目录可平滑共存）；
 * - 未知键（合法命名 + 有限数值）保留，便于「先升级 worker 后补目录」。
 */
export function normalizeWorkerMetricsSnapshot(
  raw: unknown,
): NormalizedWorkerMetricsSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const scope = raw.scope;
  if (scope !== 'host' && scope !== 'container') return null;
  const valuesRaw = raw.values;
  if (!isPlainObject(valuesRaw)) return null;

  const metrics: Record<string, number> = {};
  let count = 0;
  for (const [key, rawValue] of Object.entries(valuesRaw)) {
    if (count >= WORKER_METRIC_MAX_KEYS) break;
    if (!METRIC_KEY_RE.test(key)) continue;
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue;
    let value = rawValue;
    if (RATIO_KEYS.has(key)) value = clamp(value, 0, 1);
    if (NON_NEGATIVE_KEYS.has(key) && value < 0) continue;
    metrics[key] = value;
    count += 1;
  }

  const intervalRaw = raw.sampleIntervalMs;
  const sampleIntervalMs =
    typeof intervalRaw === 'number' &&
    Number.isFinite(intervalRaw) &&
    intervalRaw > 0 &&
    intervalRaw <= 3_600_000
      ? Math.round(intervalRaw)
      : undefined;

  return {
    scope,
    metrics,
    ...(sampleIntervalMs !== undefined ? { sampleIntervalMs } : {}),
  };
}

/** 解析落库 JSON（MySQL/SQLite 驱动可能回 string）。 */
export function parseStoredMetrics(raw: unknown): Record<string, number> {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!isPlainObject(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

export interface WorkerMetricsRangeSpec {
  range: WorkerMetricsRange;
  rangeMs: number;
  stepMs: number;
}

export const WORKER_METRICS_RANGES = {
  '1h': { rangeMs: 3_600_000, stepMs: 10_000 },
  '6h': { rangeMs: 21_600_000, stepMs: 60_000 },
  '24h': { rangeMs: 86_400_000, stepMs: 300_000 },
  '7d': { rangeMs: 604_800_000, stepMs: 1_800_000 },
} as const;

export type WorkerMetricsRange = keyof typeof WORKER_METRICS_RANGES;

export function resolveWorkerMetricsRange(
  raw: unknown,
): WorkerMetricsRangeSpec | null {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { range: '1h', ...WORKER_METRICS_RANGES['1h'] };
  }
  const range = raw.trim() as WorkerMetricsRange;
  if (!(range in WORKER_METRICS_RANGES)) return null;
  return { range, ...WORKER_METRICS_RANGES[range] };
}

export function findWorkerMetricDescriptor(
  key: string,
): WorkerMetricDescriptor | undefined {
  return CATALOG_BY_KEY.get(key as WorkerMetricKey);
}
