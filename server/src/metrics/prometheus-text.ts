/**
 * Prometheus 文本格式最小渲染器（服务端 `/api/v1/metrics` 用，零第三方依赖）。
 * 支持 gauge / counter / histogram；名称与标签转义遵循 Prometheus 0.0.4 文本格式。
 */

export interface PrometheusSample {
  labels?: Record<string, string | number>;
  value: number;
}

export interface PrometheusHistogramSample {
  labels?: Record<string, string | number>;
  /** 有限桶的累计计数（le 边界按升序），渲染器负责追加 `+Inf` 桶。 */
  buckets: Array<{ le: number; count: number }>;
  sum: number;
  count: number;
}

export interface PrometheusFamily {
  name: string;
  type: 'gauge' | 'counter' | 'histogram';
  help: string;
  samples?: PrometheusSample[];
  histograms?: PrometheusHistogramSample[];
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

function renderLabels(
  labels: Record<string, string | number> | undefined,
  extra?: [string, string],
): string {
  const entries: Array<[string, string]> = labels
    ? Object.entries(labels).map(([k, v]) => [k, String(v)])
    : [];
  if (extra) entries.push(extra);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (entries.length === 0) return '';
  return `{${entries
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(',')}}`;
}

function formatValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Number.isInteger(value) ? String(value) : String(value);
}

export function renderPrometheusText(families: PrometheusFamily[]): string {
  const lines: string[] = [];
  for (const family of [...families].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const samples = family.samples ?? [];
    const histograms = family.histograms ?? [];
    if (samples.length === 0 && histograms.length === 0) continue;
    lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
    lines.push(`# TYPE ${family.name} ${family.type}`);
    for (const sample of samples) {
      if (!Number.isFinite(sample.value)) continue;
      lines.push(
        `${family.name}${renderLabels(sample.labels)} ${formatValue(sample.value)}`,
      );
    }
    for (const h of histograms) {
      for (const bucket of h.buckets) {
        lines.push(
          `${family.name}_bucket${renderLabels(h.labels, ['le', formatValue(bucket.le)])} ${formatValue(bucket.count)}`,
        );
      }
      lines.push(
        `${family.name}_bucket${renderLabels(h.labels, ['le', '+Inf'])} ${formatValue(h.count)}`,
      );
      lines.push(
        `${family.name}_sum${renderLabels(h.labels)} ${formatValue(h.sum)}`,
      );
      lines.push(
        `${family.name}_count${renderLabels(h.labels)} ${formatValue(h.count)}`,
      );
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
