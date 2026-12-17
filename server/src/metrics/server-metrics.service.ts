import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { runtimeMetrics } from './metrics-runtime';
import {
  PrometheusFamily,
  PrometheusSample,
  renderPrometheusText,
} from './prometheus-text';

const CACHE_TTL_MS = 30_000;

function asObject(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 控制面业务指标（Prometheus `/api/v1/metrics` 数据源）。
 *
 * 一期先暴露「现有表可直接聚合出的 P0 业务指标」：Worker 池、任务、会话、Issue、
 * 产出物、模型用量/成本、待确认问题。输出带 30s 缓存，避免每次 scrape 全表 groupBy；
 * 单类查询失败只省略该类指标并 warn，不使整个 scrape 500。
 */
@Injectable()
export class ServerMetricsService {
  private readonly logger = new Logger(ServerMetricsService.name);
  /** 仅缓存 DB 聚合类指标（30s）；进程内埋点计数器每次抓取实时叠加，不受缓存延迟影响。 */
  private cachedFamilies: PrometheusFamily[] | null = null;
  private cachedAt = 0;
  private inFlight: Promise<PrometheusFamily[]> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** DB 聚合缓存 + 实时进程内埋点合并后的家族列表。 */
  private async getFamilies(): Promise<PrometheusFamily[]> {
    const now = Date.now();
    let business: PrometheusFamily[];
    if (this.cachedFamilies !== null && now - this.cachedAt < CACHE_TTL_MS) {
      business = this.cachedFamilies;
    } else {
      if (!this.inFlight) {
        this.inFlight = this.collect()
          .then((families) => {
            this.cachedFamilies = families;
            this.cachedAt = Date.now();
            return families;
          })
          .finally(() => {
            this.inFlight = null;
          });
      }
      business = await this.inFlight;
    }
    return [...business, ...runtimeMetrics.toFamilies()];
  }

  async getPrometheusText(): Promise<string> {
    return renderPrometheusText(await this.getFamilies());
  }

  /** 前端运行监控页使用的结构化快照（与 Prometheus 同源的家族/样本数据）。 */
  async getOverview(): Promise<{
    generatedAt: string;
    families: PrometheusFamily[];
  }> {
    return {
      generatedAt: new Date().toISOString(),
      families: await this.getFamilies(),
    };
  }

  /**
   * 运行监控页：MCP 代理最近失败明细（进程内滚动记录 + server 名称映射）。
   * 名称查询失败时降级 serverName=null，不阻断明细返回。
   */
  async getMcpFailures(limit = 50): Promise<{
    generatedAt: string;
    failures: Array<
      import('./metrics-runtime').McpProxyFailureRecord & {
        serverName: string | null;
      }
    >;
  }> {
    const failures = runtimeMetrics.listMcpProxyFailures(limit);
    const serverIds = [
      ...new Set(
        failures.map((f) => f.serverId).filter((id) => id && id !== 'unknown'),
      ),
    ];
    const names = new Map<string, string>();
    if (serverIds.length > 0) {
      try {
        const rows = await this.prisma.mcpServer.findMany({
          where: { id: { in: serverIds } },
          select: { id: true, name: true },
        });
        for (const row of rows) names.set(row.id, row.name);
      } catch (err) {
        this.logger.warn(
          `[metrics] 查询 MCP 服务名称失败（失败明细降级无名称）: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return {
      generatedAt: new Date().toISOString(),
      failures: failures.map((f) => ({
        ...f,
        serverName: names.get(f.serverId) ?? null,
      })),
    };
  }

  /** 供测试直接验证（绕过缓存时清 DB 聚合缓存）。 */
  clearCache(): void {
    this.cachedFamilies = null;
    this.cachedAt = 0;
  }

  private async safe<T>(
    label: string,
    fn: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.logger.warn(
        `[metrics] 聚合 ${label} 失败（本次省略该类指标）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return fallback;
    }
  }

  private async collect(): Promise<PrometheusFamily[]> {
    const [
      workers,
      taskGroups,
      sessionGroups,
      issueGroups,
      artifactGroups,
      questionGroups,
      usageGroups,
    ] = await Promise.all([
      this.safe(
        'workers',
        () =>
          this.prisma.worker.findMany({
            select: {
              workspaceId: true,
              status: true,
              load: true,
              capabilities: true,
            },
          }),
        [] as Array<{
          workspaceId: string;
          status: string;
          load: unknown;
          capabilities: unknown;
        }>,
      ),
      this.safe(
        'tasks',
        () =>
          this.prisma.task.groupBy({
            by: ['workspaceId', 'status'],
            _count: { _all: true },
          }),
        [] as Array<{
          workspaceId: string;
          status: string;
          _count: { _all: number };
        }>,
      ),
      this.safe(
        'sessions',
        () =>
          this.prisma.session.groupBy({
            by: ['workspaceId', 'status'],
            _count: { _all: true },
          }),
        [] as Array<{
          workspaceId: string;
          status: string;
          _count: { _all: number };
        }>,
      ),
      this.safe(
        'issues',
        () =>
          this.prisma.issue.groupBy({
            by: ['workspaceId', 'status'],
            _count: { _all: true },
          }),
        [] as Array<{
          workspaceId: string;
          status: string;
          _count: { _all: number };
        }>,
      ),
      this.safe(
        'artifacts',
        () =>
          this.prisma.artifact.groupBy({
            by: ['workspaceId'],
            _count: { _all: true },
          }),
        [] as Array<{ workspaceId: string; _count: { _all: number } }>,
      ),
      this.safe(
        'questions',
        () =>
          this.prisma.agentQuestion.groupBy({
            by: ['status'],
            _count: { _all: true },
          }),
        [] as Array<{ status: string; _count: { _all: number } }>,
      ),
      this.safe(
        'modelUsage',
        () =>
          this.prisma.modelUsage.groupBy({
            by: ['workspaceId', 'model'],
            _count: { _all: true },
            _sum: {
              inputTokens: true,
              outputTokens: true,
              reasoningTokens: true,
              cacheReadTokens: true,
              cacheWriteTokens: true,
              cost: true,
            },
          }),
        [] as unknown as Array<{
          workspaceId: string;
          model: string;
          _count: { _all: number };
          _sum: {
            inputTokens: number | null;
            outputTokens: number | null;
            reasoningTokens: number | null;
            cacheReadTokens: number | null;
            cacheWriteTokens: number | null;
            cost: number | null;
          };
        }>,
      ),
    ]);

    const families: PrometheusFamily[] = [];

    // ── Worker 池 ────────────────────────────────────────────────
    const workerStatusCounts = new Map<string, number>();
    const workerWorkspaceTotals = new Map<
      string,
      { active: number; capacity: number }
    >();
    const statuses = ['online', 'offline', 'degraded'];
    for (const w of workers) {
      const ws = w.workspaceId || 'ws_default';
      const key = `${ws}\u0000${w.status}`;
      workerStatusCounts.set(key, (workerStatusCounts.get(key) ?? 0) + 1);
      const bucket = workerWorkspaceTotals.get(ws) ?? {
        active: 0,
        capacity: 0,
      };
      bucket.active += asNumber(asObject(w.load).instances, 0);
      bucket.capacity += asNumber(asObject(w.capabilities).maxInstances, 0);
      workerWorkspaceTotals.set(ws, bucket);
    }
    const workerSamples: PrometheusSample[] = [];
    for (const ws of workerWorkspaceTotals.keys()) {
      for (const status of statuses) {
        workerSamples.push({
          labels: { workspace_id: ws, status },
          value: workerStatusCounts.get(`${ws}\u0000${status}`) ?? 0,
        });
      }
    }
    families.push({
      name: 'vteam_workers',
      type: 'gauge',
      help: 'Worker 节点数量（按工作空间与状态）',
      samples: workerSamples,
    });
    families.push({
      name: 'vteam_worker_active_instances',
      type: 'gauge',
      help: 'Worker 池当前活跃执行会话数（按工作空间汇总）',
      samples: [...workerWorkspaceTotals.entries()].map(([ws, t]) => ({
        labels: { workspace_id: ws },
        value: t.active,
      })),
    });
    families.push({
      name: 'vteam_worker_capacity_instances',
      type: 'gauge',
      help: 'Worker 池声明的最大并发容量（按工作空间汇总）',
      samples: [...workerWorkspaceTotals.entries()].map(([ws, t]) => ({
        labels: { workspace_id: ws },
        value: t.capacity,
      })),
    });
    families.push({
      name: 'vteam_worker_capacity_utilization_ratio',
      type: 'gauge',
      help: 'Worker 池容量利用率（活跃 / 容量，0-1）',
      samples: [...workerWorkspaceTotals.entries()]
        .filter(([, t]) => t.capacity > 0)
        .map(([ws, t]) => ({
          labels: { workspace_id: ws },
          value: Math.max(0, Math.min(1, t.active / t.capacity)),
        })),
    });

    // ── 任务 / 会话 / Issue / 产出物 状态快照 ──────────────────────
    families.push({
      name: 'vteam_tasks',
      type: 'gauge',
      help: '任务数量（按工作空间与状态）',
      samples: taskGroups.map((row) => ({
        labels: { workspace_id: row.workspaceId, status: row.status },
        value: row._count._all,
      })),
    });
    families.push({
      name: 'vteam_sessions',
      type: 'gauge',
      help: '会话数量（按工作空间与状态）',
      samples: sessionGroups.map((row) => ({
        labels: { workspace_id: row.workspaceId, status: row.status },
        value: row._count._all,
      })),
    });
    families.push({
      name: 'vteam_issues',
      type: 'gauge',
      help: 'Issue 数量（按工作空间与状态）',
      samples: issueGroups.map((row) => ({
        labels: { workspace_id: row.workspaceId, status: row.status },
        value: row._count._all,
      })),
    });
    families.push({
      name: 'vteam_artifacts',
      type: 'gauge',
      help: '产出物数量（按工作空间）',
      samples: artifactGroups.map((row) => ({
        labels: { workspace_id: row.workspaceId },
        value: row._count._all,
      })),
    });
    families.push({
      name: 'vteam_agent_questions',
      type: 'gauge',
      help: '待回答/权限确认记录数（按状态，跨空间合计）',
      samples: questionGroups.map((row) => ({
        labels: { status: row.status },
        value: row._count._all,
      })),
    });

    // ── 模型用量 / 成本（累计 counter；DB 清理导致归零由 Prometheus rate 容忍）──
    const tokenTypes: Array<{
      key:
        | 'inputTokens'
        | 'outputTokens'
        | 'reasoningTokens'
        | 'cacheReadTokens'
        | 'cacheWriteTokens';
      token_type: string;
    }> = [
      { key: 'inputTokens', token_type: 'input' },
      { key: 'outputTokens', token_type: 'output' },
      { key: 'reasoningTokens', token_type: 'reasoning' },
      { key: 'cacheReadTokens', token_type: 'cache_read' },
      { key: 'cacheWriteTokens', token_type: 'cache_write' },
    ];
    const tokenSamples: PrometheusSample[] = [];
    const callSamples: PrometheusSample[] = [];
    const costSamples: PrometheusSample[] = [];
    for (const row of usageGroups) {
      const labels = { workspace_id: row.workspaceId, model: row.model };
      callSamples.push({
        labels,
        value: row._count._all,
      });
      for (const t of tokenTypes) {
        const v = row._sum[t.key];
        if (typeof v === 'number' && Number.isFinite(v)) {
          tokenSamples.push({
            labels: { ...labels, token_type: t.token_type },
            value: v,
          });
        }
      }
      if (typeof row._sum.cost === 'number' && Number.isFinite(row._sum.cost)) {
        costSamples.push({ labels, value: row._sum.cost });
      }
    }
    families.push({
      name: 'vteam_model_calls_total',
      type: 'counter',
      help: '模型调用次数（model_usages 行数累计，按工作空间与模型）',
      samples: callSamples,
    });
    families.push({
      name: 'vteam_model_tokens_total',
      type: 'counter',
      help: '模型 token 用量累计（按工作空间、模型与 token 类型）',
      samples: tokenSamples,
    });
    families.push({
      name: 'vteam_model_cost_usd_total',
      type: 'counter',
      help: '模型费用累计（美元；仅含上游已上报费用，未知不按 0 计）',
      samples: costSamples,
    });

    families.push({
      name: 'vteam_server_info',
      type: 'gauge',
      help: '控制面信息（恒为 1）',
      samples: [
        {
          labels: {
            code_version: (process.env.CODE_VERSION ?? '').trim() || 'unknown',
          },
          value: 1,
        },
      ],
    });

    return families;
  }
}
