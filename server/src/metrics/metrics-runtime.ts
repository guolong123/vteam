/**
 * 控制面进程内业务埋点指标（P1 二期）。
 *
 * 为什么是模块级单例而不是 Nest Provider：
 * - 埋点分散在 PermissionGuard / McpProxyService / WorkerDispatcher 等热点路径，
 *   这些类的 spec 大量手工构造 TestingModule；新增必填依赖会迫使几十处测试改 mock。
 * - 进程级 counter/histogram 天然是全局的，直接 import 调用最轻；服务重启归零由
 *   Prometheus counter/rate 语义容忍。
 *
 * 标签纪律：只允许有界枚举值（permission resource/action、MCP method/outcome、
 * watchdog kind 等），禁止 session/task/user/message 等无界 ID。
 */
import {
  PrometheusFamily,
  PrometheusHistogramSample,
  PrometheusSample,
} from './prometheus-text';

export type MetricLabels = Record<string, string | number | undefined | null>;

/** MCP 代理失败明细（进程内滚动保留最近 MAX 条，供运行监控页下钻）。 */
export interface McpProxyFailureRecord {
  timestamp: string;
  serverId: string;
  method: string;
  tool?: string;
  outcome: 'error' | 'exception';
  errorCode?: string | number;
  errorMessage: string;
  durationMs: number;
}

const MCP_PROXY_FAILURE_MAX = 200;

type MetricType = 'gauge' | 'counter' | 'histogram';

interface Descriptor {
  name: string;
  type: MetricType;
  help: string;
  buckets?: number[];
}

interface SeriesState {
  labels: Array<[string, string]>;
  value: number;
  bucketCounts?: number[];
  sum?: number;
  count?: number;
}

const DEFAULT_BUCKETS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function normalizeLabels(
  labels: MetricLabels | undefined,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!labels) return out;
  for (const [k, raw] of Object.entries(labels)) {
    if (raw === undefined || raw === null) continue;
    if (!LABEL_RE.test(k))
      throw new Error(`[metrics-runtime] 非法 label 名: ${k}`);
    out.push([k, String(raw)]);
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

function seriesKey(labels: Array<[string, string]>): string {
  return labels.map(([k, v]) => `${k}=${v}`).join('\u0000');
}

export class MetricsRuntime {
  private readonly descriptors = new Map<string, Descriptor>();
  private readonly series = new Map<string, Map<string, SeriesState>>();
  /** 最近失败请求明细（按写入顺序，读取时倒序）。 */
  private readonly mcpProxyFailures: McpProxyFailureRecord[] = [];

  private ensure(
    name: string,
    type: MetricType,
    help: string,
    buckets?: number[],
  ): Descriptor {
    if (!NAME_RE.test(name)) {
      throw new Error(`[metrics-runtime] 非法指标名: ${name}`);
    }
    const existing = this.descriptors.get(name);
    if (existing) {
      if (existing.type !== type) {
        throw new Error(`[metrics-runtime] 指标 ${name} 类型不一致`);
      }
      return existing;
    }
    const desc: Descriptor = {
      name,
      type,
      help,
      ...(type === 'histogram' ? { buckets: buckets ?? DEFAULT_BUCKETS } : {}),
    };
    this.descriptors.set(name, desc);
    this.series.set(name, new Map());
    return desc;
  }

  private stateOf(
    desc: Descriptor,
    labels: MetricLabels | undefined,
  ): SeriesState {
    const normalized = normalizeLabels(labels);
    const key = seriesKey(normalized);
    const map = this.series.get(desc.name)!;
    let state = map.get(key);
    if (!state) {
      state = {
        labels: normalized,
        value: 0,
        ...(desc.type === 'histogram'
          ? {
              bucketCounts: (desc.buckets ?? []).map(() => 0),
              sum: 0,
              count: 0,
            }
          : {}),
      };
      map.set(key, state);
    }
    return state;
  }

  incCounter(
    name: string,
    help: string,
    labels?: MetricLabels,
    delta = 1,
  ): void {
    const desc = this.ensure(name, 'counter', help);
    if (!Number.isFinite(delta) || delta <= 0) return;
    this.stateOf(desc, labels).value += delta;
  }

  setGauge(
    name: string,
    help: string,
    value: number,
    labels?: MetricLabels,
  ): void {
    const desc = this.ensure(name, 'gauge', help);
    if (!Number.isFinite(value)) return;
    this.stateOf(desc, labels).value = value;
  }

  observeHistogram(
    name: string,
    help: string,
    value: number,
    labels?: MetricLabels,
    buckets?: number[],
  ): void {
    const desc = this.ensure(name, 'histogram', help, buckets);
    if (!Number.isFinite(value)) return;
    const state = this.stateOf(desc, labels);
    const bounds = desc.buckets ?? [];
    const counts = state.bucketCounts!;
    for (let i = 0; i < bounds.length; i++) {
      if (value <= bounds[i]) counts[i] += 1;
    }
    state.sum = (state.sum ?? 0) + value;
    state.count = (state.count ?? 0) + 1;
  }

  /** 记录一条 MCP 代理失败请求（滚动保留最近 200 条）。 */
  recordMcpProxyFailure(record: McpProxyFailureRecord): void {
    this.mcpProxyFailures.push({
      ...record,
      serverId: record.serverId || 'unknown',
      tool: record.tool ? record.tool.slice(0, 160) : undefined,
      errorMessage: record.errorMessage
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300),
    });
    if (this.mcpProxyFailures.length > MCP_PROXY_FAILURE_MAX) {
      this.mcpProxyFailures.splice(
        0,
        this.mcpProxyFailures.length - MCP_PROXY_FAILURE_MAX,
      );
    }
  }

  /** 最近 MCP 代理失败明细（最新在前）。 */
  listMcpProxyFailures(limit = 50): McpProxyFailureRecord[] {
    const safe = Number.isFinite(limit)
      ? Math.max(1, Math.min(MCP_PROXY_FAILURE_MAX, Math.floor(limit)))
      : 50;
    return this.mcpProxyFailures.slice(-safe).reverse();
  }

  /** 测试辅助：清空全部指标。 */
  reset(): void {
    this.descriptors.clear();
    this.series.clear();
    this.mcpProxyFailures.length = 0;
  }

  /** 转为 Prometheus family 列表（供 ServerMetricsService 每次抓取叠加渲染）。 */
  toFamilies(): PrometheusFamily[] {
    const families: PrometheusFamily[] = [];
    for (const name of [...this.descriptors.keys()].sort()) {
      const desc = this.descriptors.get(name)!;
      const map = this.series.get(name)!;
      if (map.size === 0) continue;
      const entries = [...map.values()].sort((a, b) =>
        seriesKey(a.labels) < seriesKey(b.labels)
          ? -1
          : seriesKey(a.labels) > seriesKey(b.labels)
            ? 1
            : 0,
      );
      if (desc.type === 'histogram') {
        const histograms: PrometheusHistogramSample[] = entries.map(
          (state) => ({
            labels: Object.fromEntries(state.labels),
            buckets: (desc.buckets ?? []).map((le, i) => ({
              le,
              count: state.bucketCounts?.[i] ?? 0,
            })),
            sum: state.sum ?? 0,
            count: state.count ?? 0,
          }),
        );
        families.push({
          name,
          type: 'histogram',
          help: desc.help,
          histograms,
        });
      } else {
        const samples: PrometheusSample[] = entries.map((state) => ({
          labels: Object.fromEntries(state.labels),
          value: state.value,
        }));
        families.push({
          name,
          type: desc.type,
          help: desc.help,
          samples,
        });
      }
    }
    return families;
  }
}

export const runtimeMetrics = new MetricsRuntime();
