"use client";

/**
 * 运行监控专属页面（/monitor）
 * ============================================================
 * 看板化信息架构：
 * - 顶部 KPI 卡：Worker 节点 / 并发容量 / 协作派发 / MCP 代理（大数字 + 紧凑徽章，不堆说明段落）；
 * - 紧跟一条「事件与业务」分栏条：权限拒绝 / 看门狗 / 心跳与离线 / 业务快照；
 * - Worker 资源监控：节点选择条 + 资源曲线（CPU / 内存 / 磁盘 IO）。
 *
 * 数据源：
 * - GET /metrics/overview（用户 JWT + workers.view；与 Prometheus /api/v1/metrics 同源家族）；
 * - GET /workers；GET /workers/:id/metrics。
 *
 * 口径：进程内 counter/histogram 为「控制面进程启动以来累计，重启归零」（无事件时即 0）；
 * 业务快照为当前状态 gauge；口径说明收敛到 hover title，不在卡片里铺长文案。
 */
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { WorkerMetricsPanel } from "@/src/components/workers/WorkerMetricsPanel";
import { EmptyState } from "@/src/components/ui";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

interface WorkerListItem {
  id: string;
  name: string | null;
  status: string;
  load?: { instances?: number } | null;
  capabilities?: {
    maxInstances?: number;
    engine?: "opencode" | "dsh";
  } | null;
  lastHeartbeatAt?: string | null;
}

interface PrometheusSample {
  labels?: Record<string, string | number>;
  value: number;
}

interface PrometheusHistogram {
  labels?: Record<string, string | number>;
  buckets: Array<{ le: number; count: number }>;
  sum: number;
  count: number;
}

interface PrometheusFamily {
  name: string;
  type: "gauge" | "counter" | "histogram";
  help: string;
  samples?: PrometheusSample[];
  histograms?: PrometheusHistogram[];
}

interface MetricsOverview {
  generatedAt: string;
  families: PrometheusFamily[];
}

interface McpFailureItem {
  timestamp: string;
  serverId: string;
  serverName: string | null;
  method: string;
  tool?: string;
  outcome: "error" | "exception" | string;
  errorCode?: string | number;
  errorMessage: string;
  durationMs: number;
}

interface McpFailuresResponse {
  generatedAt: string;
  failures: McpFailureItem[];
}

function findFamily(
  families: PrometheusFamily[],
  name: string,
): PrometheusFamily | undefined {
  return families.find((f) => f.name === name);
}

function sumSamples(
  family: PrometheusFamily | undefined,
  predicate?: (labels: Record<string, string | number>) => boolean,
): number | null {
  const samples = family?.samples ?? [];
  if (samples.length === 0) return null;
  let total = 0;
  let matched = false;
  for (const s of samples) {
    const labels = s.labels ?? {};
    if (predicate && !predicate(labels)) continue;
    if (!Number.isFinite(s.value)) continue;
    total += s.value;
    matched = true;
  }
  return matched ? total : null;
}

function histogramStats(family: PrometheusFamily | undefined): {
  count: number;
  avg: number | null;
} | null {
  const list = family?.histograms ?? [];
  if (list.length === 0) return null;
  let count = 0;
  let sum = 0;
  for (const h of list) {
    if (Number.isFinite(h.count)) count += h.count;
    if (Number.isFinite(h.sum)) sum += h.sum;
  }
  if (count <= 0) return { count: 0, avg: null };
  return { count, avg: sum / count };
}

function fmtRatio(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtDurationMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}

function fmtCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0";
  return Math.round(value).toLocaleString("en-US");
}

function fmtTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const WORKER_STATUS_META: Record<string, { label: string; color: string }> = {
  online: { label: "在线", color: "#10B981" },
  degraded: { label: "维护", color: "var(--color-warn-text)" },
  offline: { label: "离线", color: "var(--color-danger-text)" },
};

type Tone = "neutral" | "good" | "warn" | "danger" | "primary";

const PILL_TONE: Record<Tone, { color: string; bg: string; border: string }> = {
  neutral: {
    color: neutral[600],
    bg: neutral[50],
    border: neutral[200],
  },
  good: {
    color: "var(--color-success-text)",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.25)",
  },
  warn: {
    color: "var(--color-warn-text)",
    bg: "var(--color-warning-bg)",
    border: "var(--color-warning-border)",
  },
  danger: {
    color: "var(--color-danger-text)",
    bg: "rgba(239,68,68,0.10)",
    border: "rgba(239,68,68,0.22)",
  },
  primary: {
    color: "var(--color-accent-text)",
    bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
    border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
  },
};

function Pill({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: string;
  tone?: Tone;
}) {
  const theme = PILL_TONE[tone];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "2px 8px",
        borderRadius: radius.pill,
        border: `1px solid ${theme.border}`,
        backgroundColor: theme.bg,
        color: theme.color,
        fontSize: fontSize.xs,
        lineHeight: 1.4,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        ...baseFont,
      }}
    >
      {label && <span style={{ opacity: 0.75 }}>{label}</span>}
      <span style={{ fontWeight: 600 }}>{value}</span>
    </span>
  );
}

/** 顶部 KPI 卡：大数字 + 徽章，视觉像看板而不是段落说明。 */
function KpiCard({
  label,
  value,
  unit,
  title,
  testId,
  children,
  accent,
}: {
  label: string;
  value: string;
  unit?: string;
  title?: string;
  testId: string;
  children?: ReactNode;
  accent?: string;
}) {
  return (
    <div
      data-testid={testId}
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        padding: `${space.lg}px ${space.lg}px ${space.md}px`,
        borderRadius: radius.lg,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: "var(--color-surface)",
        minWidth: 0,
        overflow: "hidden",
        ...baseFont,
      }}
    >
      {accent && (
        <span
          aria-hidden
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: 2,
            backgroundColor: accent,
            opacity: 0.75,
          }}
        />
      )}
      <span
        title={title}
        style={{
          fontSize: fontSize.xs,
          color: neutral[500],
          fontWeight: 500,
          letterSpacing: 0.2,
        }}
      >
        {label}
      </span>
      <div style={{ display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 }}>
        <span
          style={{
            fontSize: 28,
            fontWeight: 700,
            color: neutral[900],
            lineHeight: 1.05,
            fontVariantNumeric: "tabular-nums",
            letterSpacing: -0.4,
          }}
        >
          {value}
        </span>
        {unit && (
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{unit}</span>
        )}
      </div>
      {children && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
            minHeight: 22,
            marginTop: 2,
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** 事件/业务分栏条里的单元格。 */
function StripCell({
  label,
  value,
  unit,
  title,
  testId,
  children,
}: {
  label: string;
  value?: string;
  unit?: string;
  title?: string;
  testId: string;
  children?: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        padding: `${space.md}px ${space.lg}px`,
        minWidth: 0,
        ...baseFont,
      }}
    >
      <span
        title={title}
        style={{ fontSize: fontSize.xs, color: neutral[500], fontWeight: 500 }}
      >
        {label}
      </span>
      {value !== undefined && (
        <div style={{ display: "flex", alignItems: "baseline", gap: 5 }}>
          <span
            style={{
              fontSize: 22,
              fontWeight: 700,
              color: neutral[800],
              lineHeight: 1.1,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {value}
          </span>
          {unit && (
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{unit}</span>
          )}
        </div>
      )}
      {children}
    </div>
  );
}

function SectionTitle({
  title,
  subtitle,
  right,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.md,
        flexWrap: "wrap",
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: space.sm }}>
        <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>
          {title}
        </span>
        {subtitle && (
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{subtitle}</span>
        )}
      </div>
      {right}
    </div>
  );
}

export default function MonitoringPage() {
  const token = useAuthStore((s) => s.token);
  const [selectedWorkerId, setSelectedWorkerId] = useState("");
  const [mcpFailuresOpen, setMcpFailuresOpen] = useState(false);

  useEffect(() => {
    if (!mcpFailuresOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMcpFailuresOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mcpFailuresOpen]);

  const workersQuery = useQuery({
    queryKey: ["workers"],
    queryFn: () => api.get<WorkerListItem[]>("/workers"),
    enabled: !!token,
    refetchInterval: 10_000,
  });
  const overviewQuery = useQuery({
    queryKey: ["metrics-overview"],
    queryFn: () => api.get<MetricsOverview>("/metrics/overview"),
    enabled: !!token,
    refetchInterval: 10_000,
  });
  const mcpFailuresQuery = useQuery({
    queryKey: ["metrics", "mcp-failures"],
    queryFn: () =>
      api.get<McpFailuresResponse>("/metrics/mcp-failures", {
        query: { limit: 50 },
      }),
    enabled: !!token && mcpFailuresOpen,
    refetchInterval: mcpFailuresOpen ? 10_000 : false,
  });

  const workers = useMemo(() => workersQuery.data ?? [], [workersQuery.data]);

  useEffect(() => {
    if (workers.length === 0) return;
    if (selectedWorkerId && workers.some((w) => w.id === selectedWorkerId)) {
      return;
    }
    const preferred = workers.find((w) => w.status === "online") ?? workers[0];
    setSelectedWorkerId(preferred.id);
  }, [workers, selectedWorkerId]);

  const selectedWorker = useMemo(
    () => workers.find((w) => w.id === selectedWorkerId) ?? null,
    [workers, selectedWorkerId],
  );

  const families = useMemo(
    () => overviewQuery.data?.families ?? [],
    [overviewQuery.data],
  );

  const workerStats = useMemo(() => {
    let online = 0;
    let offline = 0;
    let degraded = 0;
    let active = 0;
    let capacity = 0;
    for (const w of workers) {
      if (w.status === "online") online += 1;
      else if (w.status === "offline") offline += 1;
      else if (w.status === "degraded") degraded += 1;
      active += Number(w.load?.instances ?? 0) || 0;
      capacity += Number(w.capabilities?.maxInstances ?? 0) || 0;
    }
    return {
      total: workers.length,
      online,
      offline,
      degraded,
      active,
      capacity,
      utilization: capacity > 0 ? active / capacity : null,
    };
  }, [workers]);

  const runtime = useMemo(() => {
    const dispatchFamily = findFamily(families, "vteam_dispatch_total");
    const dispatchOk = sumSamples(dispatchFamily, (l) => l.outcome === "ok") ?? 0;
    const dispatchFailed =
      sumSamples(dispatchFamily, (l) => l.outcome === "failed") ?? 0;
    const dispatchTotal = dispatchOk + dispatchFailed;
    const dispatchDuration = histogramStats(
      findFamily(families, "vteam_dispatch_duration_seconds"),
    );

    const mcpRequestsFamily = findFamily(
      families,
      "vteam_mcp_proxy_requests_total",
    );
    const mcpTotal = sumSamples(mcpRequestsFamily) ?? 0;
    const mcpErrors =
      sumSamples(
        mcpRequestsFamily,
        (l) => l.outcome === "error" || l.outcome === "exception",
      ) ?? 0;
    const mcpDuration = histogramStats(
      findFamily(families, "vteam_mcp_proxy_duration_seconds"),
    );
    const mcpCredentialDenied =
      sumSamples(findFamily(families, "vteam_mcp_proxy_credential_denied_total")) ??
      0;

    const permissionFamily = findFamily(
      families,
      "vteam_permission_denied_total",
    );
    const permissionDenied = sumSamples(permissionFamily) ?? 0;
    const permissionTop = (permissionFamily?.samples ?? [])
      .map((s) => ({
        key: `${s.labels?.resource ?? "?"}.${s.labels?.action ?? "?"}`,
        value: s.value,
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 2);

    const watchdogFamily = findFamily(families, "vteam_watchdog_events_total");
    const watchdogTotal = sumSamples(watchdogFamily) ?? 0;
    const watchdogKinds = Object.fromEntries(
      (watchdogFamily?.samples ?? []).map((s) => [
        String(s.labels?.kind ?? "unknown"),
        s.value,
      ]),
    ) as Record<string, number>;

    const heartbeatTotal =
      sumSamples(findFamily(families, "vteam_worker_heartbeats_total")) ?? 0;
    const offlineTotal =
      sumSamples(findFamily(families, "vteam_worker_offline_total")) ?? 0;

    const tasksFamily = findFamily(families, "vteam_tasks");
    const sessionsFamily = findFamily(families, "vteam_sessions");
    const issuesFamily = findFamily(families, "vteam_issues");
    const questionsFamily = findFamily(families, "vteam_agent_questions");
    const tasksInProgress =
      sumSamples(tasksFamily, (l) => l.status === "in_progress") ?? 0;
    const tasksPendingReview =
      sumSamples(tasksFamily, (l) => l.status === "pending_review") ?? 0;
    const sessionsRunning =
      sumSamples(sessionsFamily, (l) => l.status === "running") ?? 0;
    const pendingQuestions =
      sumSamples(questionsFamily, (l) => l.status === "pending") ?? 0;
    const issuesOpen =
      sumSamples(
        issuesFamily,
        (l) => l.status === "open" || l.status === "in_progress",
      ) ?? 0;

    return {
      dispatchOk,
      dispatchFailed,
      dispatchTotal,
      dispatchRate:
        dispatchTotal > 0 ? dispatchOk / dispatchTotal : null,
      dispatchAvgMs:
        dispatchDuration?.avg !== null && dispatchDuration?.avg !== undefined
          ? dispatchDuration.avg * 1000
          : null,
      mcpTotal,
      mcpErrors,
      mcpErrorRate: mcpTotal > 0 ? mcpErrors / mcpTotal : null,
      mcpAvgMs:
        mcpDuration?.avg !== null && mcpDuration?.avg !== undefined
          ? mcpDuration.avg * 1000
          : null,
      mcpCredentialDenied,
      permissionDenied,
      permissionTop,
      watchdogTotal,
      watchdogKinds,
      heartbeatTotal,
      offlineTotal,
      tasksInProgress,
      tasksPendingReview,
      sessionsRunning,
      pendingQuestions,
      issuesOpen,
    };
  }, [families]);

  const overviewError = overviewQuery.isError
    ? isApiError(overviewQuery.error)
      ? overviewQuery.error.message
      : "加载运行指标失败"
    : null;
  const workersError = workersQuery.isError
    ? isApiError(workersQuery.error)
      ? workersQuery.error.message
      : "加载 Worker 列表失败"
    : null;

  const pageStyle: CSSProperties = {
    flex: 1,
    minHeight: 0,
    overflowY: "auto",
    backgroundColor: "var(--color-bg)",
    padding: `${space.xl}px`,
    ...baseFont,
  };
  const innerStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: space.lg,
    width: "100%",
    maxWidth: 1180,
    margin: "0 auto",
  };
  const grid4Style: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
    gap: space.md,
  };
  const stripStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
    borderRadius: radius.lg,
    border: `1px solid ${neutral[200]}`,
    backgroundColor: "var(--color-surface)",
    overflow: "hidden",
  };

  const watchdogBreakdown =
    runtime.watchdogTotal > 0
      ? [
          runtime.watchdogKinds.silent_wake
            ? `唤醒 ${fmtCount(runtime.watchdogKinds.silent_wake)}`
            : null,
          runtime.watchdogKinds.silent_failure
            ? `判败 ${fmtCount(runtime.watchdogKinds.silent_failure)}`
            : null,
          runtime.watchdogKinds.idle_timeout
            ? `空闲 ${fmtCount(runtime.watchdogKinds.idle_timeout)}`
            : null,
        ].filter((x): x is string => x !== null)
      : [];

  return (
    <main data-testid="monitoring-page" style={pageStyle}>
      <div style={innerStyle}>
        {(overviewError || workersError) && (
          <div
            data-testid="monitoring-error"
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.sm,
              padding: `${space.sm}px ${space.md}px`,
              borderRadius: radius.md,
              border: "1px solid rgba(239,68,68,0.22)",
              backgroundColor: "rgba(239,68,68,0.10)",
              color: "var(--color-danger-text)",
              fontSize: fontSize.sm,
            }}
          >
            <span style={{ flex: 1 }}>{overviewError ?? workersError}</span>
            <button
              type="button"
              onClick={() => {
                void overviewQuery.refetch();
                void workersQuery.refetch();
              }}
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
        )}

        {/* 运行概览 */}
        <section
          data-testid="monitoring-overview"
          style={{ display: "flex", flexDirection: "column", gap: space.md }}
        >
          <SectionTitle
            title="运行概览"
            right={
              <span
                title="除 Worker 节点/并发容量为实时状态外，其余事件指标为控制面进程启动以来累计，重启归零"
                style={{ fontSize: fontSize.xs, color: neutral[500] }}
              >
                {overviewQuery.dataUpdatedAt
                  ? `每 10s 刷新 · 累计指标重启归零`
                  : "加载中…"}
              </span>
            }
          />
          <div style={grid4Style}>
            <KpiCard
              testId="monitor-tile-workers"
              label="Worker 节点"
              title="当前已注册 Worker 节点与状态（GET /workers）"
              value={fmtCount(workerStats.total)}
              unit="个"
              accent="#10B981"
            >
              <Pill label="在线" value={fmtCount(workerStats.online)} tone="good" />
              <Pill
                label="离线"
                value={fmtCount(workerStats.offline)}
                tone={workerStats.offline > 0 ? "danger" : "neutral"}
              />
              <Pill
                label="维护"
                value={fmtCount(workerStats.degraded)}
                tone={workerStats.degraded > 0 ? "warn" : "neutral"}
              />
            </KpiCard>

            <KpiCard
              testId="monitor-tile-capacity"
              label="并发容量"
              title="活跃执行会话 / Worker 并发上限合计"
              value={fmtRatio(workerStats.utilization)}
              unit="利用率"
              accent="var(--color-primary)"
            >
              <div
                aria-hidden
                style={{
                  width: "100%",
                  height: 4,
                  borderRadius: radius.pill,
                  backgroundColor: neutral[100],
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    width: `${Math.min(100, (workerStats.utilization ?? 0) * 100)}%`,
                    height: "100%",
                    borderRadius: radius.pill,
                    backgroundColor:
                      (workerStats.utilization ?? 0) >= 0.8
                        ? "var(--color-warn-text)"
                        : "var(--color-primary)",
                    transition: "width .3s ease",
                  }}
                />
              </div>
              <Pill
                label="活跃"
                value={fmtCount(workerStats.active)}
                tone={workerStats.active > 0 ? "primary" : "neutral"}
              />
              <Pill label="上限" value={fmtCount(workerStats.capacity)} />
            </KpiCard>

            <KpiCard
              testId="monitor-tile-dispatch"
              label="协作派发"
              title="进程启动以来 dispatch 成功/失败累计与平均耗时"
              value={
                runtime.dispatchTotal > 0
                  ? fmtRatio(runtime.dispatchRate)
                  : fmtCount(0)
              }
              unit={runtime.dispatchTotal > 0 ? "成功率" : "次派发"}
              accent={
                runtime.dispatchFailed > 0
                  ? "var(--color-danger-text)"
                  : "var(--color-success-text)"
              }
            >
              <Pill
                label="成功"
                value={fmtCount(runtime.dispatchOk)}
                tone={runtime.dispatchOk > 0 ? "good" : "neutral"}
              />
              <Pill
                label="失败"
                value={fmtCount(runtime.dispatchFailed)}
                tone={runtime.dispatchFailed > 0 ? "danger" : "neutral"}
              />
              {runtime.dispatchAvgMs !== null && (
                <Pill label="均耗" value={fmtDurationMs(runtime.dispatchAvgMs)} />
              )}
            </KpiCard>

            <KpiCard
              testId="monitor-tile-mcp"
              label="MCP 代理"
              title="进程启动以来 MCP 代理请求、错误率、平均耗时与凭证拒绝"
              value={fmtCount(runtime.mcpTotal)}
              unit="次请求"
              accent="var(--color-chart-cyan, #06B6D4)"
            >
              {runtime.mcpTotal === 0 ? (
                <Pill label="状态" value="无请求" />
              ) : (
                <>
                  <Pill
                    label="错误率"
                    value={fmtRatio(runtime.mcpErrorRate)}
                    tone={runtime.mcpErrors > 0 ? "danger" : "good"}
                  />
                  {runtime.mcpAvgMs !== null && (
                    <Pill label="均耗" value={fmtDurationMs(runtime.mcpAvgMs)} />
                  )}
                  {runtime.mcpCredentialDenied > 0 && (
                    <Pill
                      label="凭证拒绝"
                      value={fmtCount(runtime.mcpCredentialDenied)}
                      tone="warn"
                    />
                  )}
                </>
              )}
              <button
                type="button"
                data-testid="monitor-mcp-failures-open"
                onClick={() => setMcpFailuresOpen(true)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  padding: "2px 8px",
                  borderRadius: radius.pill,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "transparent",
                  color: "var(--color-primary)",
                  fontSize: fontSize.xs,
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  whiteSpace: "nowrap",
                }}
              >
                失败明细
                {runtime.mcpErrors > 0 ? ` (${fmtCount(runtime.mcpErrors)})` : ""} ›
              </button>
            </KpiCard>
          </div>

          {/* 事件与业务分栏条 */}
          <div data-testid="monitoring-strip" style={stripStyle}>
            <StripCell
              testId="monitor-tile-permission"
              label="权限拒绝"
              title="RBAC 权限点拒绝次数（进程内累计）"
              value={fmtCount(runtime.permissionDenied)}
              unit="次"
            >
              {runtime.permissionTop.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {runtime.permissionTop.map((item) => (
                    <Pill
                      key={item.key}
                      label={item.key}
                      value={`×${fmtCount(item.value)}`}
                      tone="danger"
                    />
                  ))}
                </div>
              )}
            </StripCell>

            <StripCell
              testId="monitor-tile-watchdog"
              label="看门狗事件"
              title="事件静默自动唤醒 / 静默判败 / 空闲判死（进程内累计）"
              value={fmtCount(runtime.watchdogTotal)}
              unit="次"
            >
              {watchdogBreakdown.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {watchdogBreakdown.map((item) => (
                    <Pill key={item} label="" value={item} tone="warn" />
                  ))}
                </div>
              )}
            </StripCell>

            <StripCell
              testId="monitor-tile-heartbeat"
              label="心跳与离线"
              title="Worker 心跳接收次数 / 心跳超时判离线次数（进程内累计）"
              value={fmtCount(runtime.heartbeatTotal)}
              unit="次心跳"
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                <Pill
                  label="离线"
                  value={fmtCount(runtime.offlineTotal)}
                  tone={runtime.offlineTotal > 0 ? "danger" : "neutral"}
                />
              </div>
            </StripCell>

            <StripCell
              testId="monitor-tile-business"
              label="业务快照"
              title="当前任务 / 会话 / 待确认问题状态（非累计）"
            >
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: "4px 12px",
                }}
              >
                {[
                  { label: "运行中会话", value: runtime.sessionsRunning },
                  { label: "进行中任务", value: runtime.tasksInProgress },
                  { label: "待验收", value: runtime.tasksPendingReview },
                  { label: "待确认问题", value: runtime.pendingQuestions },
                  { label: "待处理 Issue", value: runtime.issuesOpen },
                ].map((item) => (
                  <div
                    key={item.label}
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      justifyContent: "space-between",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                      {item.label}
                    </span>
                    <span
                      style={{
                        fontSize: fontSize.md,
                        fontWeight: 700,
                        color: neutral[800],
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {fmtCount(item.value)}
                    </span>
                  </div>
                ))}
              </div>
            </StripCell>
          </div>
        </section>

        {/* Worker 资源监控 */}
        <section
          data-testid="monitoring-workers"
          style={{ display: "flex", flexDirection: "column", gap: space.md }}
        >
          <SectionTitle
            title="Worker 资源监控"
            subtitle="10s 采样 · 自动降采样"
            right={
              <Link
                href="/workers"
                style={{
                  fontSize: fontSize.sm,
                  color: "var(--color-primary)",
                  textDecoration: "none",
                }}
              >
                Worker 节点管理 →
              </Link>
            }
          />

          {workersQuery.isPending && workers.length === 0 ? (
            <div style={{ fontSize: fontSize.sm, color: neutral[500], padding: space.md }}>
              加载 Worker 节点中…
            </div>
          ) : workers.length === 0 ? (
            <div
              data-testid="monitor-workers-empty"
              style={{
                borderRadius: radius.lg,
                border: `1px dashed ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                padding: space.xl,
              }}
            >
              <EmptyState
                title="暂无 Worker 节点"
                description="节点注册入池后，这里会出现其 CPU / 内存 / 磁盘 IO 监控数据。"
                action={
                  <Link
                    href="/workers/install"
                    style={{
                      display: "inline-flex",
                      padding: `${space.sm}px ${space.lg}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      color: neutral[700],
                      textDecoration: "none",
                      fontSize: fontSize.sm,
                    }}
                  >
                    安装 Worker
                  </Link>
                }
              />
            </div>
          ) : (
            <>
              <div
                data-testid="monitoring-worker-selector"
                style={{
                  display: "flex",
                  gap: space.sm,
                  flexWrap: "wrap",
                }}
              >
                {workers.map((w) => {
                  const active = w.id === selectedWorkerId;
                  const meta =
                    WORKER_STATUS_META[w.status] ?? {
                      label: w.status,
                      color: neutral[500],
                    };
                  const instances = Number(w.load?.instances ?? 0) || 0;
                  const maxInstances =
                    Number(w.capabilities?.maxInstances ?? 0) || 0;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      data-testid="monitor-worker-chip"
                      data-worker-id={w.id}
                      data-active={active ? "true" : "false"}
                      onClick={() => setSelectedWorkerId(w.id)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.sm,
                        padding: `${space.sm}px ${space.md}px`,
                        borderRadius: radius.md,
                        border: `1px solid ${
                          active ? "var(--color-primary)" : neutral[200]
                        }`,
                        backgroundColor: active
                          ? "color-mix(in srgb, var(--color-primary) 10%, transparent)"
                          : "var(--color-surface)",
                        color: neutral[700],
                        cursor: "pointer",
                        textAlign: "left",
                        fontFamily: fontFamily.body,
                        minWidth: 180,
                      }}
                    >
                      <span
                        aria-hidden
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: "50%",
                          backgroundColor: meta.color,
                          flexShrink: 0,
                        }}
                      />
                      <span
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 2,
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            fontSize: fontSize.sm,
                            fontWeight: 600,
                            color: neutral[800],
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            maxWidth: 220,
                          }}
                        >
                          {w.name || w.id}
                        </span>
                        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                          {meta.label} · {instances}/{maxInstances} 并发 ·{" "}
                          {w.capabilities?.engine === "dsh" ? "dsh" : "opencode"}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedWorker && (
                <WorkerMetricsPanel
                  workerId={selectedWorker.id}
                  workerStatus={selectedWorker.status}
                />
              )}
            </>
          )}
        </section>
      </div>

      {mcpFailuresOpen && (
        <div
          data-testid="mcp-failures-backdrop"
          onClick={() => setMcpFailuresOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: space.xl,
            backgroundColor: "rgba(0,0,0,0.48)",
            ...baseFont,
          }}
        >
          <div
            data-testid="mcp-failures-modal"
            role="dialog"
            aria-modal="true"
            aria-label="MCP 代理失败明细"
            onClick={(e) => e.stopPropagation()}
            style={{
              display: "flex",
              flexDirection: "column",
              width: "min(880px, 100%)",
              maxHeight: "82vh",
              borderRadius: radius.lg,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              boxShadow: "0 16px 48px rgba(0,0,0,0.32)",
              overflow: "hidden",
              ...baseFont,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.md,
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[200]}`,
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>
                  MCP 代理失败明细
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                  {fmtCount(runtime.mcpErrors)} 次失败 / {fmtCount(runtime.mcpTotal)} 次请求 ·
                  错误率 {fmtRatio(runtime.mcpErrorRate)} · 滚动保留最近 200 条（重启归零）
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <button
                  type="button"
                  data-testid="mcp-failures-refresh"
                  onClick={() => void mcpFailuresQuery.refetch()}
                  style={{
                    padding: "3px 10px",
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.xs,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  刷新
                </button>
                <button
                  type="button"
                  data-testid="mcp-failures-close"
                  aria-label="关闭失败明细"
                  onClick={() => setMcpFailuresOpen(false)}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.md,
                    cursor: "pointer",
                    lineHeight: 1,
                    fontFamily: fontFamily.body,
                  }}
                >
                  ✕
                </button>
              </div>
            </div>

            <div
              data-testid="mcp-failures-list"
              style={{
                flex: 1,
                minHeight: 120,
                overflowY: "auto",
                padding: space.md,
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
              }}
            >
              {mcpFailuresQuery.isPending ? (
                <div style={{ padding: space.xl, textAlign: "center", fontSize: fontSize.sm, color: neutral[500] }}>
                  加载失败明细中…
                </div>
              ) : mcpFailuresQuery.isError ? (
                <div
                  data-testid="mcp-failures-error"
                  role="alert"
                  style={{ padding: space.lg, textAlign: "center", fontSize: fontSize.sm, color: "var(--color-danger-text)" }}
                >
                  {isApiError(mcpFailuresQuery.error)
                    ? mcpFailuresQuery.error.message
                    : "加载失败明细失败"}
                </div>
              ) : (mcpFailuresQuery.data?.failures.length ?? 0) === 0 ? (
                <div
                  data-testid="mcp-failures-empty"
                  style={{
                    padding: `${space.xxl}px ${space.lg}px`,
                    textAlign: "center",
                    fontSize: fontSize.sm,
                    color: neutral[500],
                    lineHeight: 1.7,
                  }}
                >
                  当前控制面进程启动以来暂无 MCP 代理失败记录
                </div>
              ) : (
                mcpFailuresQuery.data!.failures.map((item, idx) => (
                  <div
                    key={`${item.timestamp}-${idx}`}
                    data-testid="mcp-failure-item"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: neutral[50],
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.xs,
                        flexWrap: "wrap",
                      }}
                    >
                      <span
                        style={{
                          fontSize: fontSize.xs,
                          color: neutral[500],
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {fmtTimestamp(item.timestamp)}
                      </span>
                      <Pill
                        label="服务"
                        value={item.serverName || "未知 MCP 服务"}
                        tone="primary"
                      />
                      <Pill
                        label="方式"
                        value={item.method + (item.tool ? ` · ${item.tool}` : "")}
                      />
                      {item.errorCode !== undefined && (
                        <Pill
                          label="错误码"
                          value={String(item.errorCode)}
                          tone="danger"
                        />
                      )}
                      <span
                        style={{
                          marginLeft: "auto",
                          fontSize: fontSize.xs,
                          color: neutral[500],
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.durationMs.toFixed(1)} ms
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: fontSize.sm,
                        color: "var(--color-danger-text)",
                        lineHeight: 1.55,
                        wordBreak: "break-word",
                      }}
                    >
                      {item.errorMessage}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
