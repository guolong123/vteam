import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { MetricsTokenGuard } from './metrics-token.guard';
import { renderPrometheusText } from './prometheus-text';
import { runtimeMetrics } from './metrics-runtime';
import { ServerMetricsService } from './server-metrics.service';

describe('prometheus-text', () => {
  it('输出排序后的 HELP/TYPE 样本并转义 label', () => {
    const text = renderPrometheusText([
      {
        name: 'b_metric',
        type: 'gauge',
        help: '帮助 "文本"',
        samples: [{ labels: { a: 'x"y\\z' }, value: 1.5 }],
      },
      { name: 'empty_metric', type: 'counter', help: 'h', samples: [] },
    ]);
    expect(text).toContain('# HELP b_metric 帮助 "文本"');
    expect(text).toContain('# TYPE b_metric gauge');
    expect(text).toContain('b_metric{a="x\\"y\\\\z"} 1.5');
    expect(text).not.toContain('empty_metric');
  });
});

describe('MetricsTokenGuard', () => {
  const contextFor = (authorization?: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization } }),
      }),
    }) as never;

  it('未配置 METRICS_TOKEN → 404 fail-closed', () => {
    const guard = new MetricsTokenGuard({ get: () => '' } as never);
    expect(() => guard.canActivate(contextFor('Bearer x'))).toThrow(
      NotFoundException,
    );
  });

  it('token 不匹配 → 401；匹配 → 放行', () => {
    const guard = new MetricsTokenGuard({ get: () => 'secret' } as never);
    expect(() => guard.canActivate(contextFor('Bearer wrong'))).toThrow(
      UnauthorizedException,
    );
    expect(guard.canActivate(contextFor('Bearer secret'))).toBe(true);
  });
});

describe('ServerMetricsService', () => {
  const makePrisma = () => ({
    worker: {
      findMany: jest.fn().mockResolvedValue([
        {
          workspaceId: 'ws_default',
          status: 'online',
          load: { instances: 2 },
          capabilities: { maxInstances: 10 },
        },
        {
          workspaceId: 'ws_default',
          status: 'offline',
          load: { instances: 0 },
          capabilities: { maxInstances: 10 },
        },
      ]),
    },
    task: {
      groupBy: jest.fn().mockResolvedValue([
        {
          workspaceId: 'ws_default',
          status: 'in_progress',
          _count: { _all: 3 },
        },
      ]),
    },
    session: {
      groupBy: jest
        .fn()
        .mockResolvedValue([
          { workspaceId: 'ws_default', status: 'running', _count: { _all: 1 } },
        ]),
    },
    issue: { groupBy: jest.fn().mockResolvedValue([]) },
    artifact: { groupBy: jest.fn().mockResolvedValue([]) },
    agentQuestion: {
      groupBy: jest
        .fn()
        .mockResolvedValue([{ status: 'pending', _count: { _all: 2 } }]),
    },
    mcpServer: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'ms_1', name: 'gitee-ent' }]),
    },
    modelUsage: {
      groupBy: jest.fn().mockResolvedValue([
        {
          workspaceId: 'ws_default',
          model: 'opencode-go/deepseek',
          _count: { _all: 4 },
          _sum: {
            inputTokens: 100,
            outputTokens: 20,
            reasoningTokens: 0,
            cacheReadTokens: 30,
            cacheWriteTokens: 0,
            cost: 0.5,
          },
        },
        {
          workspaceId: 'ws_default',
          model: 'unknown-cost-model',
          _count: { _all: 1 },
          _sum: {
            inputTokens: 10,
            outputTokens: 5,
            reasoningTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            cost: null,
          },
        },
      ]),
    },
  });

  it('聚合业务指标并渲染预期 family；单类查询失败不使整体 500；结果带缓存', async () => {
    const prisma = makePrisma();
    prisma.issue.groupBy.mockRejectedValue(new Error('boom'));
    const service = new ServerMetricsService(prisma as never);
    const text = await service.getPrometheusText();
    expect(text).toContain(
      'vteam_workers{status="online",workspace_id="ws_default"} 1',
    );
    expect(text).toContain(
      'vteam_workers{status="offline",workspace_id="ws_default"} 1',
    );
    expect(text).toContain(
      'vteam_worker_capacity_utilization_ratio{workspace_id="ws_default"} 0.1',
    );
    expect(text).toContain(
      'vteam_tasks{status="in_progress",workspace_id="ws_default"} 3',
    );
    expect(text).toContain(
      'vteam_sessions{status="running",workspace_id="ws_default"} 1',
    );
    expect(text).toContain('vteam_agent_questions{status="pending"} 2');
    expect(text).toContain(
      'vteam_model_tokens_total{model="opencode-go/deepseek",token_type="input",workspace_id="ws_default"} 100',
    );
    expect(text).toContain(
      'vteam_model_cost_usd_total{model="opencode-go/deepseek",workspace_id="ws_default"} 0.5',
    );
    expect(text).not.toContain('model="unknown-cost-model"} 0'); // 未知成本不按 0 计
    expect(text).not.toContain('vteam_issues');
    expect(text).toContain('vteam_server_info');

    // 第二次走缓存，不再触发查询
    await service.getPrometheusText();
    expect(prisma.worker.findMany).toHaveBeenCalledTimes(1);
  });

  it('进程内埋点指标每次抓取实时叠加，不受 DB 聚合缓存延迟影响', async () => {
    runtimeMetrics.reset();
    const prisma = makePrisma();
    const service = new ServerMetricsService(prisma as never);
    await service.getPrometheusText();
    runtimeMetrics.incCounter('vteam_test_live_total', '实时计数', { k: 'v' });
    const text = await service.getPrometheusText();
    expect(text).toContain('vteam_test_live_total{k="v"} 1');
    expect(prisma.worker.findMany).toHaveBeenCalledTimes(1);
    runtimeMetrics.reset();
  });

  it('getOverview 返回与 Prometheus 同源的结构化家族（含实时埋点）', async () => {
    runtimeMetrics.reset();
    const prisma = makePrisma();
    const service = new ServerMetricsService(prisma as never);
    runtimeMetrics.incCounter('vteam_test_overview_total', 'h', { k: 'v' });
    const snap = await service.getOverview();
    expect(typeof snap.generatedAt).toBe('string');
    const names = snap.families.map((f) => f.name);
    expect(names).toContain('vteam_workers');
    expect(names).toContain('vteam_test_overview_total');
    const runtime = snap.families.find(
      (f) => f.name === 'vteam_test_overview_total',
    );
    expect(runtime?.samples).toEqual([{ labels: { k: 'v' }, value: 1 }]);
    runtimeMetrics.reset();
  });

  it('getMcpFailures：返回最近失败明细并映射 serverName；名称查询失败降级 null', async () => {
    runtimeMetrics.reset();
    runtimeMetrics.recordMcpProxyFailure({
      timestamp: '2026-12-17T01:02:03.000Z',
      serverId: 'ms_1',
      method: 'tools/call',
      tool: 'search',
      outcome: 'error',
      errorCode: 'MCP_PROXY_CREDENTIAL_MISSING',
      errorMessage: '缺少凭证',
      durationMs: 3.2,
    });
    const prisma = makePrisma();
    const service = new ServerMetricsService(prisma as never);
    const res = await service.getMcpFailures(50);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]).toMatchObject({
      serverId: 'ms_1',
      serverName: 'gitee-ent',
      method: 'tools/call',
      tool: 'search',
      errorCode: 'MCP_PROXY_CREDENTIAL_MISSING',
      errorMessage: '缺少凭证',
    });
    prisma.mcpServer.findMany.mockRejectedValue(new Error('db down'));
    const degraded = await service.getMcpFailures();
    expect(degraded.failures[0].serverName).toBeNull();
    runtimeMetrics.reset();
  });
});
