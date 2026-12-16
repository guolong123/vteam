"use client";

/**
 * Worker 详情页「资源监控」区块（可扩展指标一期）。
 *
 * 布局设计：
 * - 顶部：标题 + 口径徽标 + 时间范围切换；
 * - 图表区改为 2 列（≥760px）：CPU / 内存并排，磁盘 IO 独占整行（双序列更舒展）；
 * - 每张卡顶部先给「当前值 + 峰值/均值」摘要，再画图，避免长摘要挤在标题行换行；
 * - 窄卡给曲线传 maxXTicks=4~5 与更宽的 y 轴留白，时间标签与字节/速率刻度不再重叠。
 *
 * 数据源：GET /workers/:id/metrics?range=1h|6h|24h|7d（服务端降采样，空桶 null）。
 * 不支持的指标/旧 worker/离线断档均显式提示，不把「未上报」画成 0。
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import {
  CHART_COLORS,
  LineChart,
  fmtPct,
  type Series,
} from "@/src/components/stats/charts";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

export type WorkerMetricsRange = "1h" | "6h" | "24h" | "7d";

const RANGE_OPTIONS: Array<{ key: WorkerMetricsRange; label: string }> = [
  { key: "1h", label: "1 小时" },
  { key: "6h", label: "6 小时" },
  { key: "24h", label: "24 小时" },
  { key: "7d", label: "7 天" },
];

interface MetricPoint {
  t: string;
  value: number | null;
}

interface MetricSeries {
  key: string;
  label: string;
  unit: string;
  group: string;
  points: MetricPoint[];
}

interface MetricSummary {
  avg: number | null;
  max: number | null;
}

interface MetricsHistoryResponse {
  workerId: string;
  range: WorkerMetricsRange;
  from: string;
  to: string;
  stepMs: number;
  scope: "host" | "container" | null;
  series: MetricSeries[];
  summary: Record<string, MetricSummary>;
}

function fmtBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (abs >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (abs >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (abs >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

function fmtRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${fmtBytes(value)}/s`;
}

function fmtTimeLabel(iso: string, range: WorkerMetricsRange): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (range === "7d") {
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

function lastNonNull(points: MetricPoint[] | undefined): number | null {
  if (!points) return null;
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].value !== null) return points[i].value;
  }
  return null;
}

function Card({
  title,
  testId,
  children,
  style,
}: {
  title: string;
  testId: string;
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <div
      data-testid={testId}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        padding: `${space.md}px ${space.lg}px`,
        borderRadius: radius.lg,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: neutral[50],
        minWidth: 0,
        ...baseFont,
        ...style,
      }}
    >
      <span
        style={{
          fontSize: fontSize.sm,
          fontWeight: 600,
          color: neutral[700],
        }}
      >
        {title}
      </span>
      {children}
    </div>
  );
}

/** 摘要条：当前值 + 峰值/均值，独立成行，换行自然不挤标题。 */
function SummaryRow({
  hero,
  heroHint,
  meta,
}: {
  hero: ReactNode;
  heroHint?: string;
  meta?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: `${space.xs}px ${space.md}px`,
        minHeight: 34,
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: space.sm, flexWrap: "wrap" }}>
        <span
          style={{
            fontSize: fontSize.lg,
            fontWeight: 700,
            color: neutral[800],
            lineHeight: 1.25,
            fontVariantNumeric: "tabular-nums",
            ...baseFont,
          }}
        >
          {hero}
        </span>
        {heroHint && (
          <span style={{ fontSize: fontSize.xs, color: neutral[500], ...baseFont }}>
            {heroHint}
          </span>
        )}
      </div>
      {meta && (
        <span
          style={{
            fontSize: fontSize.xs,
            color: neutral[500],
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
            ...baseFont,
          }}
        >
          {meta}
        </span>
      )}
    </div>
  );
}

/** 图表缺失态（不画空线、不显示伪造 0）。 */
function NoMetric({ text }: { text: string }) {
  return (
    <div
      data-testid="worker-metric-empty"
      style={{
        height: 150,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.md,
        border: `1px dashed ${neutral[200]}`,
        fontSize: fontSize.xs,
        color: neutral[500],
        textAlign: "center",
        padding: `0 ${space.md}px`,
        ...baseFont,
      }}
    >
      {text}
    </div>
  );
}

function LegendDot({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        fontSize: fontSize.xs,
        color: neutral[600],
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        ...baseFont,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          backgroundColor: color,
          flexShrink: 0,
        }}
      />
      {label} {value}
    </span>
  );
}

export function WorkerMetricsPanel({
  workerId,
  workerStatus,
}: {
  workerId: string;
  workerStatus?: string;
}) {
  const token = useAuthStore((s) => s.token);
  const [range, setRange] = useState<WorkerMetricsRange>("1h");

  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: ["worker-metrics", workerId, range],
    queryFn: () =>
      api.get<MetricsHistoryResponse>(`/workers/${workerId}/metrics`, {
        query: { range },
      }),
    enabled: !!token && !!workerId,
    refetchInterval: 10_000,
  });

  const byKey = useMemo(() => {
    const map = new Map<string, MetricSeries>();
    for (const s of data?.series ?? []) map.set(s.key, s);
    return map;
  }, [data]);

  const labels = useMemo(() => {
    const first = data?.series[0];
    if (!first) return [];
    return first.points.map((p) => fmtTimeLabel(p.t, range));
  }, [data, range]);

  const valuesOf = (key: string): (number | null)[] =>
    byKey.get(key)?.points.map((p) => p.value) ?? [];

  const chartSeries = (
    key: string,
    name: string,
    color: string,
    area = false,
  ): Series => ({
    key,
    name,
    values: valuesOf(key),
    color,
    area,
  });

  const cpuSeries = byKey.get("cpu_usage_ratio");
  const memUsedSeries = byKey.get("memory_used_bytes");
  const memTotalSeries = byKey.get("memory_total_bytes");
  const diskReadSeries = byKey.get("disk_read_bytes_per_second");
  const diskWriteSeries = byKey.get("disk_write_bytes_per_second");
  const netRxSeries = byKey.get("network_receive_bytes_per_second");
  const netTxSeries = byKey.get("network_transmit_bytes_per_second");
  const cpuLatest = lastNonNull(cpuSeries?.points);
  const memUsedLatest = lastNonNull(memUsedSeries?.points);
  const memTotalLatest = lastNonNull(memTotalSeries?.points);
  const memRatioLatest =
    memUsedLatest !== null && memTotalLatest !== null && memTotalLatest > 0
      ? memUsedLatest / memTotalLatest
      : null;
  const diskReadLatest = lastNonNull(diskReadSeries?.points);
  const diskWriteLatest = lastNonNull(diskWriteSeries?.points);
  const fsUsed = lastNonNull(byKey.get("filesystem_used_bytes")?.points);
  const fsTotal = lastNonNull(byKey.get("filesystem_total_bytes")?.points);
  const netRx = lastNonNull(byKey.get("network_receive_bytes_per_second")?.points);
  const netTx = lastNonNull(byKey.get("network_transmit_bytes_per_second")?.points);
  const load1 = lastNonNull(byKey.get("load1")?.points);
  const cpuPeak = data?.summary.cpu_usage_ratio?.max ?? null;
  const cpuAvg = data?.summary.cpu_usage_ratio?.avg ?? null;
  const memPeak = data?.summary.memory_used_bytes?.max ?? null;
  const diskReadPeak = data?.summary.disk_read_bytes_per_second?.max ?? null;
  const diskWritePeak = data?.summary.disk_write_bytes_per_second?.max ?? null;
  const netRxPeak = data?.summary.network_receive_bytes_per_second?.max ?? null;
  const netTxPeak = data?.summary.network_transmit_bytes_per_second?.max ?? null;
  const hasAnyData = (data?.series.length ?? 0) > 0;

  const cardStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    padding: `${space.xl}px`,
    borderRadius: radius.lg,
    backgroundColor: "var(--color-surface)",
    border: `1px solid ${neutral[200]}`,
    ...baseFont,
  };

  return (
    <section data-testid="worker-metrics-panel" style={cardStyle}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.md,
          flexWrap: "wrap",
          borderBottom: `1px solid ${neutral[100]}`,
          paddingBottom: space.sm,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
          <span aria-hidden style={{ fontSize: fontSize.lg, lineHeight: 1, color: neutral[500] }}>
            ◔
          </span>
          <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>
            资源监控
          </span>
          <span
            data-testid="worker-metrics-scope"
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              padding: "1px 8px",
              borderRadius: radius.pill,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: neutral[50],
            }}
          >
            {data?.scope === "container"
              ? "容器口径（cgroup）"
              : data?.scope === "host"
                ? "宿主机口径"
                : "口径未知"}
          </span>
        </div>
        <div
          role="tablist"
          aria-label="资源监控时间范围"
          data-testid="worker-metrics-ranges"
          style={{ display: "flex", gap: 4 }}
        >
          {RANGE_OPTIONS.map((opt) => {
            const active = opt.key === range;
            return (
              <button
                key={opt.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`worker-metrics-range-${opt.key}`}
                onClick={() => setRange(opt.key)}
                style={{
                  padding: `${space.xs}px ${space.sm + 2}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${active ? "var(--color-primary)" : neutral[200]}`,
                  backgroundColor: active
                    ? "color-mix(in srgb, var(--color-primary) 12%, transparent)"
                    : "var(--color-surface)",
                  color: active ? "var(--color-primary)" : neutral[600],
                  fontSize: fontSize.xs,
                  fontWeight: active ? 600 : 500,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {workerStatus === "offline" && hasAnyData && (
        <div
          data-testid="worker-metrics-offline-note"
          style={{
            fontSize: fontSize.xs,
            color: "var(--color-warn-text)",
            padding: `${space.xs}px ${space.sm}px`,
            borderRadius: radius.md,
            backgroundColor: "var(--color-warning-bg)",
            border: "1px solid var(--color-warning-border)",
          }}
        >
          节点当前离线，下方为该节点最后一次上报前的历史数据。
        </div>
      )}

      {isPending ? (
        <div style={{ fontSize: fontSize.sm, color: neutral[500], padding: space.md }}>
          加载资源指标中…
        </div>
      ) : isError ? (
        <div
          data-testid="worker-metrics-error"
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            fontSize: fontSize.sm,
            color: "var(--color-danger-text)",
          }}
        >
          <span>{isApiError(error) ? error.message : "加载资源指标失败"}</span>
          <button
            type="button"
            data-testid="worker-metrics-retry"
            onClick={() => refetch()}
            style={{
              padding: `2px ${space.sm}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.xs,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            重试
          </button>
        </div>
      ) : !hasAnyData ? (
        <div
          data-testid="worker-metrics-empty-state"
          style={{
            fontSize: fontSize.sm,
            color: neutral[500],
            lineHeight: 1.7,
            padding: `${space.md}px 0`,
          }}
        >
          该节点暂未上报资源指标。可能是旧版本 worker（升级后自动开始采集），或当前时间范围内没有采样数据。
        </div>
      ) : (
        <>
          <div
            data-testid="worker-metrics-charts"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 380px), 1fr))",
              gap: space.md,
              alignItems: "stretch",
            }}
          >
            <Card title="CPU 使用率" testId="worker-metric-card-cpu">
              {cpuSeries ? (
                <>
                  <SummaryRow
                    hero={cpuLatest !== null ? fmtPct(cpuLatest) : "—"}
                    meta={`峰值 ${cpuPeak !== null ? fmtPct(cpuPeak) : "—"} · 均值 ${
                      cpuAvg !== null ? fmtPct(cpuAvg) : "—"
                    }`}
                  />
                  <LineChart
                    labels={labels}
                    series={[
                      chartSeries("cpu_usage_ratio", "CPU 使用率", CHART_COLORS.tasksCreated, true),
                    ]}
                    height={170}
                    format={(v) => fmtPct(v)}
                    testId="worker-metrics-cpu-chart"
                    showLastValue
                    maxXTicks={4}
                    leftPad={48}
                    ariaLabel="CPU 使用率趋势"
                  />
                </>
              ) : (
                <NoMetric text="该节点未上报 CPU 指标" />
              )}
            </Card>

            <Card title="内存使用" testId="worker-metric-card-memory">
              {memUsedSeries ? (
                <>
                  <SummaryRow
                    hero={memUsedLatest !== null ? fmtBytes(memUsedLatest) : "—"}
                    heroHint={
                      memTotalLatest !== null
                        ? `/ ${fmtBytes(memTotalLatest)}${
                            memRatioLatest !== null ? ` · ${fmtPct(memRatioLatest)}` : ""
                          }`
                        : undefined
                    }
                    meta={`峰值 ${memPeak !== null ? fmtBytes(memPeak) : "—"}`}
                  />
                  <LineChart
                    labels={labels}
                    series={[
                      chartSeries(
                        "memory_used_bytes",
                        "已用内存",
                        CHART_COLORS.tasksCompleted,
                        true,
                      ),
                    ]}
                    height={170}
                    format={(v) => fmtBytes(v)}
                    testId="worker-metrics-memory-chart"
                    maxXTicks={4}
                    leftPad={72}
                    zeroBased={false}
                    ariaLabel="内存使用趋势"
                  />
                </>
              ) : (
                <NoMetric text="该节点未上报内存指标" />
              )}
            </Card>

            <Card title="磁盘 IO" testId="worker-metric-card-disk">
              {diskReadSeries || diskWriteSeries ? (
                <>
                  <SummaryRow
                    hero={
                      <span style={{ display: "inline-flex", gap: space.lg, flexWrap: "wrap" }}>
                        <LegendDot
                          color={CHART_COLORS.cacheRead}
                          label="读取"
                          value={fmtRate(diskReadLatest)}
                        />
                        <LegendDot
                          color={CHART_COLORS.artifacts}
                          label="写入"
                          value={fmtRate(diskWriteLatest)}
                        />
                      </span>
                    }
                    meta={`读峰值 ${fmtRate(diskReadPeak)} · 写峰值 ${fmtRate(diskWritePeak)}`}
                  />
                  <LineChart
                    labels={labels}
                    series={[
                      ...(diskReadSeries
                        ? [chartSeries("disk_read_bytes_per_second", "读取", CHART_COLORS.cacheRead)]
                        : []),
                      ...(diskWriteSeries
                        ? [
                            chartSeries(
                              "disk_write_bytes_per_second",
                              "写入",
                              CHART_COLORS.artifacts,
                            ),
                          ]
                        : []),
                    ]}
                    height={180}
                    format={(v) => fmtRate(v)}
                    testId="worker-metrics-disk-chart"
                    maxXTicks={4}
                    leftPad={78}
                    zeroBased
                    ariaLabel="磁盘 IO 趋势"
                  />
                </>
              ) : (
                <NoMetric text="该节点未上报磁盘 IO 指标（非 Linux 平台可能不支持）" />
              )}
            </Card>

            <Card title="网络速率" testId="worker-metric-card-network">
              {netRxSeries || netTxSeries ? (
                <>
                  <SummaryRow
                    hero={
                      <span style={{ display: "inline-flex", gap: space.lg, flexWrap: "wrap" }}>
                        <LegendDot
                          color={CHART_COLORS.tasksCompleted}
                          label="接收"
                          value={fmtRate(netRx)}
                        />
                        <LegendDot
                          color={CHART_COLORS.reasoning}
                          label="发送"
                          value={fmtRate(netTx)}
                        />
                      </span>
                    }
                    meta={`接收峰值 ${fmtRate(netRxPeak)} · 发送峰值 ${fmtRate(netTxPeak)}`}
                  />
                  <LineChart
                    labels={labels}
                    series={[
                      ...(netRxSeries
                        ? [
                            chartSeries(
                              "network_receive_bytes_per_second",
                              "接收",
                              CHART_COLORS.tasksCompleted,
                            ),
                          ]
                        : []),
                      ...(netTxSeries
                        ? [
                            chartSeries(
                              "network_transmit_bytes_per_second",
                              "发送",
                              CHART_COLORS.reasoning,
                            ),
                          ]
                        : []),
                    ]}
                    height={180}
                    format={(v) => fmtRate(v)}
                    testId="worker-metrics-network-chart"
                    maxXTicks={4}
                    leftPad={78}
                    zeroBased
                    ariaLabel="网络速率趋势"
                  />
                </>
              ) : (
                <NoMetric text="该节点未上报网络速率指标（非 Linux 平台可能不支持）" />
              )}
            </Card>
          </div>

          <div
            data-testid="worker-metrics-extra"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: space.md,
            }}
          >
            {[
              {
                label: "磁盘容量",
                value:
                  fsUsed !== null && fsTotal !== null
                    ? `${fmtBytes(fsUsed)} / ${fmtBytes(fsTotal)}`
                    : "未上报",
              },
              {
                label: "1 分钟负载",
                value: load1 !== null ? load1.toFixed(2) : "容器口径不适用",
              },
              {
                label: "采样粒度",
                value:
                  data?.stepMs !== undefined
                    ? data.stepMs >= 60_000
                      ? `${Math.round(data.stepMs / 60_000)} 分钟`
                      : `${Math.round(data.stepMs / 1000)} 秒`
                    : "—",
              },
            ].map((item) => (
              <div
                key={item.label}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                  padding: `${space.sm}px ${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: neutral[50],
                  ...baseFont,
                }}
              >
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{item.label}</span>
                <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800] }}>
                  {item.value}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export default WorkerMetricsPanel;
