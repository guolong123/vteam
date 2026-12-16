/**
 * Prometheus 文本格式最小渲染器（服务端 `/api/v1/metrics` 用，零第三方依赖）。
 * 仅覆盖业务聚合所需的 gauge / counter；名称与标签转义遵循 Prometheus 0.0.4 文本格式。
 */

export interface PrometheusSample {
  labels?: Record<string, string | number>;
  value: number;
}

export interface PrometheusFamily {
  name: string;
  type: 'gauge' | 'counter';
  help: string;
  samples: PrometheusSample[];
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
): string {
  if (!labels) return '';
  const entries = Object.entries(labels).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  if (entries.length === 0) return '';
  return `{${entries
    .map(([k, v]) => `${k}="${escapeLabelValue(String(v))}"`)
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
    if (family.samples.length === 0) continue;
    lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
    lines.push(`# TYPE ${family.name} ${family.type}`);
    for (const sample of family.samples) {
      if (!Number.isFinite(sample.value)) continue;
      lines.push(
        `${family.name}${renderLabels(sample.labels)} ${formatValue(sample.value)}`,
      );
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
