import { HttpException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { McpCredentialsService } from '../mcp-credentials/mcp-credentials.service';
import { McpProxyUserResolver } from './mcp-proxy.user-resolver';
import { McpProxyUpstreamPool } from './mcp-proxy.upstream-pool';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import {
  MCP_PROXY_DEFAULT_TIMEOUT_MS,
  MCP_PROXY_ERRORS,
  MCP_PROXY_SERVER_INFO_META_KEY,
  MCP_PROXY_SERVER_NAME,
  MCP_PROXY_SERVER_VERSION,
  MCP_PROXY_SUPPORTED_PROTOCOL_VERSIONS,
  McpProxyError,
  readEngineSessionId,
  stripClientMeta,
} from './mcp-proxy.constants';

/** 一次代理请求的上下文（controller 校验 worker token 后传入）。 */
export interface McpProxyCallContext {
  serverId: string;
  workerId: string;
  /** worker 空间；旧全局 token 模式为 undefined，此时退回 server 自身空间。 */
  workerSpaceId?: string;
  signal?: AbortSignal;
}

/** JSON-RPC 响应形状。 */
interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * MCP 凭证代理。
 *
 * 对下游：一个普通 MCP server（initialize / tools/list / tools/call / ping）。
 * 对上游：按 `_meta` 里的引擎 sessionID 解析调用者，选择凭证，重建上游请求。
 *
 * 关键边界：
 * - `_meta` 只作路由，不作认证；worker token 已在 controller 校验。
 * - 只要 server 配了 personal 绑定，调用者没有 personal 凭证就报错，不回落共享。
 */
/** 把请求体归约为有界的方法标签（避免任意 method 打爆 Prometheus cardinality）。 */
function proxyMethodLabel(body: unknown): string {
  if (Array.isArray(body)) return 'batch';
  const msg = asRecord(body);
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (
    method === 'initialize' ||
    method === 'ping' ||
    method === 'server/discover' ||
    method === 'tools/list' ||
    method === 'tools/call'
  ) {
    return method;
  }
  return 'other';
}

function rpcResponseHasError(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        'error' in (item as Record<string, unknown>),
    );
  }
  return (
    body !== null &&
    typeof body === 'object' &&
    'error' in (body as Record<string, unknown>)
  );
}

/** 从请求体提取 tools/call 工具名（有界截断，供失败明细展示）。 */
function proxyToolName(body: unknown): string | undefined {
  const msg = asRecord(body);
  const params = asRecord(msg.params);
  const raw = params.name;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return raw.trim().slice(0, 160);
}

/** 脱敏失败文案，避免把上游回显的 bearer/token 类内容带进监控页。 */
function sanitizeFailureMessage(message: string): string {
  return message
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(
      /((?:api[_-]?key|token|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,
      '$1***',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** 从 JSON-RPC 响应体提取首个错误（平台 code 优先，其次 JSON-RPC code）。 */
function extractRpcError(body: unknown):
  | {
      code?: string | number;
      message: string;
    }
  | undefined {
  const items = Array.isArray(body) ? body : [body];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const err = (item as Record<string, unknown>).error;
    if (!err || typeof err !== 'object') continue;
    const e = err as { code?: unknown; message?: unknown; data?: unknown };
    const data =
      e.data && typeof e.data === 'object'
        ? (e.data as { code?: unknown })
        : {};
    const platformCode = typeof data.code === 'string' ? data.code : undefined;
    return {
      code: platformCode ?? (typeof e.code === 'number' ? e.code : undefined),
      message:
        typeof e.message === 'string' && e.message
          ? sanitizeFailureMessage(e.message)
          : '未知错误',
    };
  }
  return undefined;
}

@Injectable()
export class McpProxyService {
  private readonly logger = new Logger(McpProxyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: McpCredentialsService,
    private readonly userResolver: McpProxyUserResolver,
    private readonly pool: McpProxyUpstreamPool,
  ) {}

  /** 处理一条或一批 JSON-RPC 消息；返回 HTTP 状态与响应体。 */
  async handle(
    body: unknown,
    ctx: McpProxyCallContext,
  ): Promise<{ status: number; body: unknown }> {
    const startedAt = process.hrtime.bigint();
    const serverId = ctx.serverId || 'unknown';
    const method = proxyMethodLabel(body);
    const tool = proxyToolName(body);
    const observe = (
      outcome: string,
      errorInfo?: { code?: string | number; message: string },
    ): void => {
      const elapsedSec = Number(process.hrtime.bigint() - startedAt) / 1e9;
      runtimeMetrics.incCounter(
        'vteam_mcp_proxy_requests_total',
        'MCP 凭证代理请求次数（按 server/method/outcome）',
        { server_id: serverId, method, outcome },
      );
      runtimeMetrics.observeHistogram(
        'vteam_mcp_proxy_duration_seconds',
        'MCP 凭证代理请求耗时（秒）',
        elapsedSec,
        { server_id: serverId, method },
      );
      if (outcome !== 'ok') {
        runtimeMetrics.recordMcpProxyFailure({
          timestamp: new Date().toISOString(),
          serverId,
          method,
          ...(tool ? { tool } : {}),
          outcome: outcome === 'exception' ? 'exception' : 'error',
          ...(errorInfo?.code !== undefined
            ? { errorCode: errorInfo.code }
            : {}),
          errorMessage: errorInfo?.message ?? '未知错误',
          durationMs: Math.round(elapsedSec * 10000) / 10,
        });
      }
    };
    try {
      if (Array.isArray(body)) {
        const out: JsonRpcResponse[] = [];
        for (const message of body) {
          const response = await this.handleOne(message, ctx);
          if (response) out.push(response);
        }
        const result =
          out.length > 0
            ? { status: 200, body: out }
            : { status: 202, body: { accepted: true } };
        if (rpcResponseHasError(result.body)) {
          observe('error', extractRpcError(result.body));
        } else {
          observe('ok');
        }
        return result;
      }
      const response = await this.handleOne(body, ctx);
      const result = response
        ? { status: 200, body: response }
        : { status: 202, body: { accepted: true } };
      if (rpcResponseHasError(result.body)) {
        observe('error', extractRpcError(result.body));
      } else {
        observe('ok');
      }
      return result;
    } catch (err) {
      observe('exception', {
        message: sanitizeFailureMessage(
          err instanceof Error ? err.message : String(err),
        ),
      });
      throw err;
    }
  }

  private async handleOne(
    message: unknown,
    ctx: McpProxyCallContext,
  ): Promise<JsonRpcResponse | null> {
    const msg = asRecord(message);
    const method = typeof msg.method === 'string' ? msg.method : '';
    const id = msg.id;
    const isNotification = id === undefined;

    // 通知（notifications/initialized 等）不需要响应。
    if (isNotification) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return this.result(id, this.initialize(msg.params));
      }
      if (method === 'server/discover') {
        return this.result(id, this.discover());
      }
      if (method === 'ping') {
        return this.result(id, {});
      }
      if (method === 'tools/list') {
        const server = await this.loadServer(ctx);
        return this.result(id, await this.listTools(server));
      }
      if (method === 'tools/call') {
        const server = await this.loadServer(ctx);
        return this.result(id, await this.callTool(server, msg.params, ctx));
      }
      return this.error(
        id,
        -32601,
        `Method not found: ${method}`,
        'METHOD_NOT_FOUND',
      );
    } catch (e) {
      if (e instanceof McpProxyError) {
        if (
          e.code === MCP_PROXY_ERRORS.CREDENTIAL_MISSING ||
          e.code === MCP_PROXY_ERRORS.CREDENTIAL_FORBIDDEN
        ) {
          runtimeMetrics.incCounter(
            'vteam_mcp_proxy_credential_denied_total',
            'MCP 代理凭证缺失/拒绝次数（按 server 与错误码）',
            { server_id: ctx.serverId || 'unknown', reason: e.code },
          );
        }
        return this.error(id, e.rpcCode, e.message, e.code);
      }
      if (e instanceof HttpException) {
        const response = e.getResponse();
        const body =
          response && typeof response === 'object'
            ? (response as { code?: unknown; message?: unknown })
            : {};
        return this.error(
          id,
          -32000,
          typeof body.message === 'string' ? body.message : e.message,
          typeof body.code === 'string' ? body.code : 'MCP_PROXY_HTTP_ERROR',
        );
      }
      this.logger.error(
        `MCP 代理内部错误：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
      );
      return this.error(id, -32603, 'MCP 代理内部错误', 'INTERNAL_ERROR');
    }
  }

  private initialize(params: unknown): unknown {
    const p = asRecord(params);
    const requested =
      typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-03-26';
    return {
      protocolVersion: requested,
      capabilities: { tools: {} },
      serverInfo: {
        name: MCP_PROXY_SERVER_NAME,
        version: MCP_PROXY_SERVER_VERSION,
      },
    };
  }

  /**
   * MCP 2026-07-28 协议协商（`server/discover`）。
   *
   * 只声明代理实际支持的 legacy 版本 + tools 能力：新版客户端（opencode / dsh 的
   * SDK）探测到没有 2026-07-28 重叠后会回退 legacy `initialize`，避免把探测请求
   * 误记为 METHOD_NOT_FOUND 失败；同时带上 modern 结果要求的缓存字段与 serverInfo 元数据。
   */
  private discover(): unknown {
    return {
      supportedVersions: [...MCP_PROXY_SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: { tools: {} },
      ttlMs: 0,
      cacheScope: 'private',
      _meta: {
        [MCP_PROXY_SERVER_INFO_META_KEY]: {
          name: MCP_PROXY_SERVER_NAME,
          version: MCP_PROXY_SERVER_VERSION,
        },
      },
    };
  }

  private async listTools(server: {
    id: string;
    name: string;
  }): Promise<{ tools: unknown[] }> {
    const rows = await this.toolRows(server);
    return {
      tools: rows.map((row) => ({
        name: this.remoteNameOf(row, server.name),
        description: row.description ?? undefined,
        inputSchema:
          row.schema && typeof row.schema === 'object'
            ? row.schema
            : { type: 'object', properties: {} },
      })),
    };
  }

  private async callTool(
    server: {
      id: string;
      name: string;
      type: string;
      url: string | null;
      headers: unknown;
      templateVars: unknown;
    },
    params: unknown,
    ctx: McpProxyCallContext,
  ): Promise<unknown> {
    const p = asRecord(params);
    const name = typeof p.name === 'string' ? p.name : '';
    if (!name) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.INVALID_PARAMS,
        'tools/call 缺少工具名',
        -32602,
      );
    }
    if (server.type !== 'remote' || !server.url) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.LOCAL_UNSUPPORTED,
        '凭证代理当前只支持 remote（HTTP）型 MCP server',
      );
    }

    const meta = asRecord(p._meta);
    const engineSessionId = readEngineSessionId(meta);
    if (!engineSessionId) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.SESSION_REQUIRED,
        'tools/call 缺少会话标识（_meta sessionID），无法选择凭证',
      );
    }
    // 会话归属用 **worker 所在空间**，不是 MCP server 的空间：
    // 平台 MCP 常在 ws_system，而调用它的会话在普通空间（如 ws_default）。
    // 全局 worker token 模式下 ctx.workerSpaceId 为空，必须按 workerId 回查。
    const workspaceId =
      ctx.workerSpaceId ??
      (await this.workerWorkspace(ctx.workerId)) ??
      (await this.serverWorkspace(server.id));
    const caller = await this.userResolver.resolve({
      engineSessionId,
      workerId: ctx.workerId,
      workspaceId,
    });
    if (!caller) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.SESSION_UNKNOWN,
        '会话未归属于当前 worker/空间，拒绝调用',
      );
    }

    const toolRow = await this.findTool(server, name);
    if (!toolRow) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.UNKNOWN_TOOL,
        `未知工具：${name}`,
        -32602,
      );
    }

    const renderedHeaders = await this.renderHeaders(
      server,
      caller.userId,
      workspaceId,
    );
    const renderedUrl = await this.credentials.renderUrlTemplate(server.url, {
      templateVars: server.templateVars,
      userId: caller.userId,
      workspaceId,
    });
    const headers = renderedHeaders.headers;
    const secrets = [...renderedHeaders.secrets, ...renderedUrl.secrets];
    // 池 key 必须包含渲染后的 URL：不同调用者 / 凭证轮换后的 query 凭证对应不同上游地址
    const key = `${server.id}:${JSON.stringify({ url: renderedUrl.url, headers })}`;

    let client: Awaited<ReturnType<McpProxyUpstreamPool['acquire']>>;
    try {
      client = await this.pool.acquire({
        key,
        serverId: server.id,
        url: renderedUrl.url,
        headers,
      });
    } catch (e) {
      const message = this.sanitize(
        e instanceof Error ? e.message : String(e),
        secrets,
      );
      throw new McpProxyError(
        MCP_PROXY_ERRORS.UPSTREAM_UNAVAILABLE,
        `上游 MCP 服务连接失败：${message}`,
      );
    }

    const timeout = Number(
      process.env.MCP_PROXY_TIMEOUT_MS ?? MCP_PROXY_DEFAULT_TIMEOUT_MS,
    );
    try {
      const result = await client.callTool(
        {
          name: this.remoteNameOf(toolRow, server.name),
          arguments: asRecord(p.arguments),
          _meta: stripClientMeta(meta),
        },
        undefined,
        {
          signal: ctx.signal,
          timeout: Number.isFinite(timeout)
            ? timeout
            : MCP_PROXY_DEFAULT_TIMEOUT_MS,
        },
      );
      return result;
    } catch (e) {
      const message = this.sanitize(
        e instanceof Error ? e.message : String(e),
        secrets,
      );
      if (/401|unauthorized|403|forbidden/i.test(message)) {
        await this.pool.invalidate(key);
        throw new McpProxyError(
          MCP_PROXY_ERRORS.UPSTREAM_UNAUTHORIZED,
          `上游 MCP 服务拒绝凭证：${message}`,
        );
      }
      if (/404|not found|session/i.test(message)) {
        await this.pool.invalidate(key);
      }
      throw new McpProxyError(
        MCP_PROXY_ERRORS.UPSTREAM_UNAVAILABLE,
        `上游 MCP 服务调用失败：${message}`,
      );
    }
  }

  /**
   * 渲染 headers 里的 {{ var }}。
   *
   * 每个变量按 templateVars[var] 选择凭证定义，再用该次调用选出的凭证明文做
   * **单次**替换（不递归展开）。空 headers 允许（凭证可能只在 URL 模板中）。
   */
  private async renderHeaders(
    server: {
      id: string;
      headers: unknown;
      templateVars: unknown;
    },
    userId: string | null,
    workspaceId: string,
  ): Promise<{ headers: Record<string, string>; secrets: string[] }> {
    const { values, secrets } = await this.credentials.renderTemplates(
      server.headers,
      {
        templateVars: server.templateVars,
        userId,
        workspaceId,
      },
    );
    return { headers: values, secrets };
  }

  private async loadServer(ctx: McpProxyCallContext) {
    const server = await this.prisma.mcpServer.findUnique({
      where: { id: ctx.serverId },
    });
    if (!server || !server.enabled) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.SERVER_NOT_FOUND,
        `MCP 服务器 ${ctx.serverId} 不存在或已停用`,
      );
    }
    if (
      ctx.workerSpaceId &&
      server.workspaceId !== ctx.workerSpaceId &&
      server.workspaceId !== 'ws_system'
    ) {
      throw new McpProxyError(
        MCP_PROXY_ERRORS.SERVER_FORBIDDEN,
        'MCP 服务器不属于当前 worker 的空间',
      );
    }
    return server;
  }

  /** worker 所属空间（全局 token 模式下没有 workerSpaceId，只能按 workerId 回查）。 */
  private async workerWorkspace(workerId: string): Promise<string | undefined> {
    const row = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: { workspaceId: true },
    });
    return row?.workspaceId ?? undefined;
  }

  private async serverWorkspace(serverId: string): Promise<string> {
    const row = await this.prisma.mcpServer.findUnique({
      where: { id: serverId },
      select: { workspaceId: true },
    });
    return row?.workspaceId ?? 'ws_default';
  }

  private async toolRows(server: { id: string; name: string }) {
    return this.prisma.tool.findMany({
      where: {
        mcpServer: { in: [server.id, server.name] },
        enabled: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  private async findTool(
    server: { id: string; name: string },
    remoteName: string,
  ) {
    const rows = await this.toolRows(server);
    return (
      rows.find((row) => this.remoteNameOf(row, server.name) === remoteName) ??
      null
    );
  }

  /** 上游工具名：Tool.name = `${serverName}_${remoteName}`；不匹配时退回 action。 */
  private remoteNameOf(
    tool: { name: string; action: string },
    serverName: string,
  ): string {
    const prefix = `${serverName}_`;
    return tool.name.startsWith(prefix)
      ? tool.name.slice(prefix.length)
      : tool.action;
  }

  /** 错误文本脱敏：已知凭证明文（含 URL 编码形态）绝不回显。 */
  private sanitize(message: string, secrets: string[]): string {
    let out = message;
    for (const secret of secrets) {
      if (!secret) continue;
      out = out.split(secret).join('****');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        out = out.split(encoded).join('****');
      }
    }
    return out;
  }

  private result(id: unknown, result: unknown): JsonRpcResponse {
    return { jsonrpc: '2.0', id: id ?? null, result };
  }

  private error(
    id: unknown,
    code: number,
    message: string,
    platformCode: string,
  ): JsonRpcResponse {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message, data: { code: platformCode } },
    };
  }
}
