/**
 * 轻量指标注册表 + Prometheus 文本渲染（无第三方依赖）。
 *
 * 设计目标（worker 指标一期）：
 * - 指标由「描述符 + 值」注册，扩展新指标不改协议/存储/接口形状；
 * - 支持 gauge / counter / histogram 三种 Prometheus 原生类型；
 * - 统一预置有界 label（如 worker_id），防止高基数字段进 label；
 * - 渲染严格遵循 Prometheus 文本格式 0.0.4，做 HELP/label 转义。
 */

export type MetricType = 'gauge' | 'counter' | 'histogram';

export interface MetricDescriptor {
  name: string;
  type: MetricType;
  help: string;
  /** 仅 histogram 使用（升序有限桶边界）。 */
  buckets?: readonly number[];
}

type LabelPairs = ReadonlyArray<readonly [string, string]>;

interface SeriesState {
  labels: LabelPairs;
  value: number;
  /** histogram 专用 */
  bucketCounts?: number[];
  sum?: number;
  count?: number;
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Prometheus 文本格式数值：整数原样，小数直接 String（拒绝非有限值在调用侧已处理）。 */
function formatValue(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(value);
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function normalizeLabels(
  labels: Record<string, string | number | undefined | null> | undefined,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!labels) return out;
  for (const [key, raw] of Object.entries(labels)) {
    if (!LABEL_NAME_RE.test(key)) {
      throw new Error(`[metrics] 非法 label 名: ${key}`);
    }
    if (raw === undefined || raw === null) continue;
    out.push([key, String(raw)]);
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

function labelKey(labels: LabelPairs): string {
  return labels.map(([k, v]) => `${k}=${v}`).join('\u0000');
}

/** 渲染 labels 片段（含预置 label；空则返回空串）。 */
function renderLabels(labels: LabelPairs, extra?: [string, string]): string {
  const pairs = extra ? [...labels, extra] : [...labels];
  if (pairs.length === 0) return '';
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return `{${pairs
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(',')}}`;
}

export class MetricRegistry {
  private readonly descriptors = new Map<string, MetricDescriptor>();
  private readonly seriesByName = new Map<string, Map<string, SeriesState>>();
  private readonly defaultLabels: Array<[string, string]>;

  constructor(options: { labels?: Record<string, string> } = {}) {
    this.defaultLabels = normalizeLabels(options.labels);
  }

  defineGauge(name: string, help: string): void {
    this.define({ name, type: 'gauge', help });
  }

  defineCounter(name: string, help: string): void {
    this.define({ name, type: 'counter', help });
  }

  defineHistogram(
    name: string,
    help: string,
    buckets: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  ): void {
    this.define({ name, type: 'histogram', help, buckets: [...buckets].sort((a, b) => a - b) });
  }

  private define(desc: MetricDescriptor): void {
    if (!METRIC_NAME_RE.test(desc.name)) {
      throw new Error(`[metrics] 非法指标名: ${desc.name}`);
    }
    const existing = this.descriptors.get(desc.name);
    if (existing) {
      if (existing.type !== desc.type) {
        throw new Error(`[metrics] 指标 ${desc.name} 重复定义且类型不一致`);
      }
      return;
    }
    this.descriptors.set(desc.name, desc);
    this.seriesByName.set(desc.name, new Map());
  }

  private labelsOf(labels?: Record<string, string | number | undefined | null>): LabelPairs {
    const merged = new Map<string, string>();
    for (const [k, v] of this.defaultLabels) merged.set(k, v);
    for (const [k, v] of normalizeLabels(labels)) merged.set(k, v);
    return [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  private descOf(name: string): MetricDescriptor {
    const desc = this.descriptors.get(name);
    if (!desc) {
      throw new Error(`[metrics] 未注册指标: ${name}`);
    }
    return desc;
  }

  private seriesOf(name: string, labels?: Record<string, string | number | undefined | null>): SeriesState {
    const desc = this.descOf(name);
    const keyLabels = this.labelsOf(labels);
    const seriesMap = this.seriesByName.get(name)!;
    const key = labelKey(keyLabels);
    let series = seriesMap.get(key);
    if (!series) {
      series = {
        labels: keyLabels,
        value: 0,
        ...(desc.type === 'histogram'
          ? {
              bucketCounts: (desc.buckets ?? []).map(() => 0),
              sum: 0,
              count: 0,
            }
          : {}),
      };
      seriesMap.set(key, series);
    }
    return series;
  }

  /** 设置 gauge / counter 值（counter 用 setCounter 保留单调覆盖；普通 incCounter 用于累加）。 */
  /** 清空某个指标的所有 series（用于按状态枚举刷新 gauge，避免旧状态残留）。 */
  resetMetric(name: string): void {
    this.descOf(name);
    this.seriesByName.set(name, new Map());
  }

  setGauge(name: string, value: number, labels?: Record<string, string | number | undefined | null>): void {
    const desc = this.descOf(name);
    if (desc.type === 'histogram') {
      throw new Error(`[metrics] ${name} 是 histogram，不能 setGauge`);
    }
    if (!Number.isFinite(value)) return;
    const series = this.seriesOf(name, labels);
    series.value = value;
  }

  setCounter(name: string, value: number, labels?: Record<string, string | number | undefined | null>): void {
    const desc = this.descOf(name);
    if (desc.type !== 'counter') {
      throw new Error(`[metrics] ${name} 不是 counter`);
    }
    if (!Number.isFinite(value) || value < 0) return;
    const series = this.seriesOf(name, labels);
    series.value = value;
  }

  incCounter(name: string, delta = 1, labels?: Record<string, string | number | undefined | null>): void {
    const desc = this.descOf(name);
    if (desc.type !== 'counter') {
      throw new Error(`[metrics] ${name} 不是 counter`);
    }
    if (!Number.isFinite(delta) || delta < 0) return;
    const series = this.seriesOf(name, labels);
    series.value += delta;
  }

  observeHistogram(name: string, value: number, labels?: Record<string, string | number | undefined | null>): void {
    const desc = this.descOf(name);
    if (desc.type !== 'histogram') {
      throw new Error(`[metrics] ${name} 不是 histogram`);
    }
    if (!Number.isFinite(value)) return;
    const buckets = desc.buckets ?? [];
    const series = this.seriesOf(name, labels);
    const bucketCounts = series.bucketCounts!;
    for (let i = 0; i < buckets.length; i++) {
      if (value <= buckets[i]) bucketCounts[i] += 1;
    }
    series.sum = (series.sum ?? 0) + value;
    series.count = (series.count ?? 0) + 1;
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    const names = [...this.descriptors.keys()].sort();
    for (const name of names) {
      const desc = this.descriptors.get(name)!;
      const seriesMap = this.seriesByName.get(name)!;
      if (seriesMap.size === 0) continue;
      lines.push(`# HELP ${name} ${escapeHelp(desc.help)}`);
      lines.push(`# TYPE ${name} ${desc.type}`);
      const entries = [...seriesMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      for (const [, series] of entries) {
        if (desc.type === 'histogram') {
          const buckets = desc.buckets ?? [];
          const counts = series.bucketCounts!;
          for (let i = 0; i < buckets.length; i++) {
            lines.push(
              `${name}_bucket${renderLabels(series.labels, ['le', formatValue(buckets[i])])} ${formatValue(counts[i])}`,
            );
          }
          lines.push(
            `${name}_bucket${renderLabels(series.labels, ['le', '+Inf'])} ${formatValue(series.count ?? 0)}`,
          );
          lines.push(`${name}_sum${renderLabels(series.labels)} ${formatValue(series.sum ?? 0)}`);
          lines.push(`${name}_count${renderLabels(series.labels)} ${formatValue(series.count ?? 0)}`);
        } else {
          lines.push(`${name}${renderLabels(series.labels)} ${formatValue(series.value)}`);
        }
      }
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  }
}
