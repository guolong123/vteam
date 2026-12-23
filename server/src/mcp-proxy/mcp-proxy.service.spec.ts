import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { ForbiddenException } from '@nestjs/common';
import { McpCredentialsService } from '../mcp-credentials/mcp-credentials.service';
import { PrismaService } from '../prisma/prisma.service';
import { McpProxyService } from './mcp-proxy.service';
import { McpProxyUpstreamPool } from './mcp-proxy.upstream-pool';
import { McpProxyUserResolver } from './mcp-proxy.user-resolver';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import { renderPrometheusText } from '../metrics/prometheus-text';

/**
 * 真实上游 MCP（最小 Streamable HTTP 实现）：
 * - initialize → 返回工具能力 + Mcp-Session-Id
 * - notifications/initialized → 202
 * - tools/list / tools/call → JSON-RPC 结果
 * - tools/call 记录收到的 Authorization，供断言“代理真的换了 header”
 */
function startUpstream(): Promise<{
  url: string;
  authSeen: string[];
  urlSeen: string[];
  close: () => Promise<void>;
}> {
  const authSeen: string[] = [];
  const urlSeen: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url) {
      urlSeen.push(req.url);
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const msg = JSON.parse(raw) as {
        id?: unknown;
        method?: string;
        params?: unknown;
      };
      const send = (result: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      };
      if (msg.method === 'initialize') {
        res.setHeader('Mcp-Session-Id', 'upstream-session-1');
        send({
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-upstream', version: '1.0.0' },
        });
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'tools/list') {
        send({
          tools: [
            {
              name: 'echo',
              description: 'echo auth',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        });
        return;
      }
      if (msg.method === 'tools/call') {
        authSeen.push(String(req.headers.authorization ?? ''));
        send({ content: [{ type: 'text', text: 'ok' }] });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'method not found' },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        authSeen,
        urlSeen,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

describe('McpProxyService（真实上游 MCP）', () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let service: McpProxyService;
  let pool: McpProxyUpstreamPool;

  const serverRow = {
    id: 'ms_1',
    name: 'gitee',
    type: 'remote',
    url: '',
    headers: { 'x-extra': 'static-extra', Authorization: 'Bearer {{ token }}' },
    templateVars: { token: 'mc_0000000001' },
    enabled: true,
    workspaceId: 'ws_a',
  };
  const toolRow = {
    id: 'tl_1',
    name: 'gitee_echo',
    action: 'echo',
    description: 'echo auth',
    schema: { type: 'object', properties: {} },
    enabled: true,
    createdAt: new Date(),
  };

  const prisma = {
    mcpServer: { findUnique: jest.fn() },
    tool: { findMany: jest.fn() },
    worker: {
      findUnique: jest.fn().mockResolvedValue({ workspaceId: 'ws_a' }),
    },
  };
  const credentials = {
    resolveForCallerScope: jest.fn(),
    renderTemplates: jest.fn(),
    renderUrlTemplate: jest.fn(),
  };
  const userResolver = {
    resolve: jest.fn(),
  };

  beforeAll(async () => {
    upstream = await startUpstream();
    serverRow.url = upstream.url;
    pool = new McpProxyUpstreamPool();
    service = new McpProxyService(
      prisma as unknown as PrismaService,
      credentials as unknown as McpCredentialsService,
      userResolver as unknown as McpProxyUserResolver,
      pool,
    );
  });

  afterAll(async () => {
    await pool.onModuleDestroy();
    await upstream.close();
  });

  beforeEach(() => {
    upstream.authSeen.length = 0;
    upstream.urlSeen.length = 0;
    credentials.resolveForCallerScope.mockReset();
    credentials.renderTemplates.mockReset();
    credentials.renderTemplates.mockImplementation(
      async (json: Record<string, string> | null) => ({
        values: json ?? {},
        secrets: [],
      }),
    );
    credentials.renderUrlTemplate.mockReset();
    credentials.renderUrlTemplate.mockImplementation(async (url: string) => ({
      url,
      secrets: [],
    }));
    prisma.mcpServer.findUnique.mockResolvedValue(serverRow);
    prisma.tool.findMany.mockResolvedValue([toolRow]);
    userResolver.resolve.mockResolvedValue({ sessionId: 's_1', userId: 'u_a' });
  });

  it('tools/list 返回平台同步的工具目录', async () => {
    const out = await service.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );
    expect(out.status).toBe(200);
    expect(out.body).toEqual(
      expect.objectContaining({
        result: {
          tools: [
            expect.objectContaining({
              name: 'echo',
              description: 'echo auth',
            }),
          ],
        },
      }),
    );
  });

  it('tools/call：按模板变量选择凭证并注入上游 Authorization', async () => {
    credentials.renderTemplates.mockResolvedValue({
      values: {
        'x-extra': 'static-extra',
        Authorization: 'Bearer token-alice',
      },
      secrets: ['token-alice'],
    });

    const out = await service.handle(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: {},
          _meta: { 'ai.opencode/sessionID': 'ses_a' },
        },
      },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );

    expect(out.status).toBe(200);
    expect(credentials.renderTemplates).toHaveBeenCalledWith(
      serverRow.headers,
      expect.objectContaining({
        templateVars: { token: 'mc_0000000001' },
        userId: 'u_a',
        workspaceId: 'ws_a',
      }),
    );
    expect(upstream.authSeen).toEqual(['Bearer token-alice']);
  });

  it('无 workerSpaceId 时按 worker 所在空间查会话（平台 MCP 在 ws_system 也能用）', async () => {
    const originalWorkspace = serverRow.workspaceId;
    serverRow.workspaceId = 'ws_system';
    prisma.worker.findUnique.mockResolvedValueOnce({
      workspaceId: 'ws_default',
    });
    credentials.renderTemplates.mockResolvedValue({
      values: { Authorization: 'Bearer token-alice' },
      secrets: ['token-alice'],
    });

    const out = await service.handle(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: {},
          _meta: { 'ai.opencode/sessionID': 'ses_a' },
        },
      },
      { serverId: 'ms_1', workerId: 'w_1' },
    );

    expect(out.status).toBe(200);
    expect(userResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        engineSessionId: 'ses_a',
        workspaceId: 'ws_default',
      }),
    );
    serverRow.workspaceId = originalWorkspace;
  });

  it('tools/call：URL 模板按调用者渲染（查询串 apikey）并进入上游连接池 key', async () => {
    const originalUrl = serverRow.url;
    serverRow.url = `${upstream.url}?apikey={{ key }}`;
    credentials.renderTemplates.mockResolvedValue({
      values: { Authorization: 'Bearer same-header' },
      secrets: ['same-header'],
    });
    credentials.renderUrlTemplate
      .mockResolvedValueOnce({
        url: `${upstream.url}?apikey=token%2Balice`,
        secrets: ['token+alice'],
      })
      .mockResolvedValueOnce({
        url: `${upstream.url}?apikey=token%2Bbob`,
        secrets: ['token+bob'],
      });
    const call = (id: number) =>
      service.handle(
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'echo',
            arguments: {},
            _meta: { 'ai.opencode/sessionID': 'ses_a' },
          },
        },
        { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
      );

    const first = await call(41);
    const second = await call(42);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(credentials.renderUrlTemplate).toHaveBeenCalledWith(
      `${upstream.url}?apikey={{ key }}`,
      expect.objectContaining({
        templateVars: { token: 'mc_0000000001' },
        userId: 'u_a',
        workspaceId: 'ws_a',
      }),
    );
    // 渲染后 URL 不同 → 池 key 不同 → 不会复用第一条上游连接
    expect([...new Set(upstream.urlSeen)].sort()).toEqual([
      '/mcp?apikey=token%2Balice',
      '/mcp?apikey=token%2Bbob',
    ]);
    serverRow.url = originalUrl;
  });

  it('tools/call：缺 sessionID → 明确错误，不建立上游连接', async () => {
    const out = await service.handle(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: {} },
      },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );
    expect(out.body).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          data: { code: 'MCP_PROXY_SESSION_REQUIRED' },
        }),
      }),
    );
    expect(upstream.authSeen).toEqual([]);
  });

  it('server/discover 返回 legacy 协议列表与 tools 能力，不记为失败且方法标签不落 other', async () => {
    runtimeMetrics.reset();
    const out = await service.handle(
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'server/discover',
        params: {
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );
    expect(out.status).toBe(200);
    expect(out.body).toEqual({
      jsonrpc: '2.0',
      id: 30,
      result: {
        supportedVersions: expect.arrayContaining([
          '2025-11-25',
          '2025-06-18',
          '2025-03-26',
        ]),
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: 'private',
        _meta: {
          'io.modelcontextprotocol/serverInfo': {
            name: 'vteam-mcp-proxy',
            version: '1.0.0',
          },
        },
      },
    });
    expect(
      (out.body as { result: { supportedVersions: string[] } }).result
        .supportedVersions,
    ).not.toContain('2026-07-28');
    expect(runtimeMetrics.listMcpProxyFailures(200)).toEqual([]);
    const text = renderPrometheusText(runtimeMetrics.toFamilies());
    expect(text).toContain(
      'vteam_mcp_proxy_requests_total{method="server/discover",outcome="ok",server_id="ms_1"} 1',
    );
    runtimeMetrics.reset();
  });

  it('未知 method 仍返回 METHOD_NOT_FOUND（不吞掉真正的协议错误）', async () => {
    const out = await service.handle(
      { jsonrpc: '2.0', id: 31, method: 'no/such/method' },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );
    expect(out.body).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          code: -32601,
          data: { code: 'METHOD_NOT_FOUND' },
        }),
      }),
    );
  });

  it('tools/call：凭证选择失败 → 返回平台错误码，不包装成 INTERNAL_ERROR', async () => {
    credentials.renderTemplates.mockRejectedValue(
      new ForbiddenException({
        code: 'MCP_PROXY_PERSONAL_CREDENTIAL_MISSING',
        message: '该 MCP 服务要求个人凭证，但当前调用者未配置',
      }),
    );
    const out = await service.handle(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: {},
          _meta: { 'ai.opencode/sessionID': 'ses_a' },
        },
      },
      { serverId: 'ms_1', workerId: 'w_1', workerSpaceId: 'ws_a' },
    );
    expect(out.body).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          data: { code: 'MCP_PROXY_PERSONAL_CREDENTIAL_MISSING' },
        }),
      }),
    );
  });
});
