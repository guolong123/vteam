import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { z } from 'zod';
import { Public } from '../auth/decorators/public.decorator';
import { TASK_TRANSITIONS } from '../common/constants/task.constants';
import { ISSUE_TRANSITIONS } from '../issues/issues.constants';
import { WorkerTokenGuard } from '../workers/worker-token.guard';
import { PrismaService } from '../prisma/prisma.service';
import {
  runWithTenant,
  type TenantContext,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import {
  PLATFORM_MCP_ALWAYS_ALLOW_TOOLS,
  PLATFORM_MCP_ERRORS,
  PLATFORM_MCP_SERVER_NAME,
  PLATFORM_MCP_SERVER_VERSION,
  SECRET_COMMAND_BUDGET_HEADER,
  secretCommandBudgetHeaderValue,
} from './platform-mcp.constants';
import { PlatformMcpService } from './platform-mcp.service';
import { PlatformToolPermissionService } from './platform-tool-permission.service';
import { readEngineSessionId } from '../mcp-proxy/mcp-proxy.constants';
import {
  buildPlatformMcpTools,
  zodObjectToJsonSchema,
  type PlatformMcpTool,
} from './platform-mcp.tools';

/**
 * x-worker-id header：worker 注入的会话归属标识。MCP 调用本身不携带「当前任务」，
 * server 无法从 opencode 会话感知归属，故由 controller 读取该 header 并透传给
 * 每个工具 handler，service.assertWorkerTask 内做 worker↔task Session 归属校验。
 */
const WORKER_ID_HEADER = 'x-worker-id';

/** MCP 协议版本（2025-03-26：tools.listChanged/call 由协议级处理，本 server 实现 v1）。 */
const MCP_PROTOCOL_VERSION = '2025-03-26';

/**
 * 阻塞 tools/call 心跳间隔（≤60s）。opencode 1.18.32 对零字节挂起的
 * tools/call 在约 240s（60s 扫描相位）客户端 abort；30s 间隔保证任意扫描
 * 窗口内都有字节到达，重置其空闲判定。
 */
const MCP_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * 仅对声明接受 text/event-stream 的客户端发心跳。opencode MCP 客户端
 * `Accept: application/json, text/event-stream` 走 SSE 帧；curl 的默认
 * 通配 Accept 不含 event-stream，永不接管响应，最终正文保持纯 JSON。
 */
function acceptsEventStream(req: Request): boolean {
  return String(req.headers.accept ?? '')
    .split(',')
    .some((part) => part.split(';')[0].trim() === 'text/event-stream');
}

/** JSON-RPC 通知无 id：心跳接管后的错误帧仍需回填请求 id。 */
function messageId(body: unknown): unknown {
  const msg = body as { id?: unknown } | null | undefined;
  return msg && typeof msg === 'object' ? msg.id : undefined;
}

/** JSON-RPC 错误码（JSON-RPC 2.0 规范）。 */
const ERROR_METHOD_NOT_FOUND = -32601;
const ERROR_INVALID_PARAMS = -32602;
const ERROR_INTERNAL_ERROR = -32603;

/**
 * 错误报文里结构化 `details` 的追加上限（字符）。报文是**给 agent 的行动依据**，
 * 不是载荷转储 ⇒ 超限即截断并留 `…`，避免一次 409 吃掉上下文窗口。
 */
const MAX_ERROR_DETAILS_CHARS = 600;

/**
 * 状态机错误码 → 迁移表（**单一事实来源**：本文件不硬编码任何动作清单，
 * 新增/调整迁移动作只改 `ISSUE_TRANSITIONS` / `TASK_TRANSITIONS`）。
 */
const TRANSITION_TABLES: Record<
  string,
  Record<
    string,
    { readonly from: readonly string[] | string; readonly to: string }
  >
> = {
  ISSUE_INVALID_TRANSITION: ISSUE_TRANSITIONS,
  TASK_INVALID_TRANSITION: TASK_TRANSITIONS,
};

/** `from` 归一为数组（issue 表恒为数组，task 表为单值）。 */
function fromStatusesOf(from: readonly string[] | string): readonly string[] {
  return typeof from === 'string' ? [from] : from;
}

/** 一行式取值渲染：数组 `[a,b]`、对象紧凑 JSON、其余原样（保持可 grep / 可解析）。 */
function renderDetailValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => renderDetailValue(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * 当前态 → 合法动作（含每个动作的去向）。
 * `current` 不可判定（缺失/非字符串，如并发冲突读到 null）⇒ 空表，不臆造动作。
 */
function legalActionsFor(
  table: Record<
    string,
    { readonly from: readonly string[] | string; readonly to: string }
  >,
  current: unknown,
): { actions: string[]; to: Record<string, string> } {
  if (typeof current !== 'string') {
    return { actions: [], to: {} };
  }
  const actions = Object.entries(table)
    .filter(([, spec]) => fromStatusesOf(spec.from).includes(current))
    .map(([action]) => action);
  return {
    actions,
    to: Object.fromEntries(actions.map((action) => [action, table[action].to])),
  };
}

/**
 * 平台 MCP Streamable HTTP 端点（阶段 1）。
 *
 * - `POST /api/v1/platform-mcp`：`@Public()` 跳过全局 JwtAuthGuard（APP_GUARD），
 *   `@UseGuards(WorkerTokenGuard)` 校验 `X-Worker-Token`（与用户 JWT 隔离，D1）。
 * - 手写 JSON-RPC 四方法分发（计划 9 回退：SDK `StreamableHTTPServerTransport`
 *   Hono getRequestListener 与 NestJS 集成实测 400）——不经 SDK transport，
 *   仅用 zod schema 校验 + PlatformMcpService 方法：initialize / tools/list /
 *   tools/call / 未知 method。带 id 请求 → 200 + result/error；通知（无 id，
 *   如 notifications/initialized）→ 响应体 `{accepted:true}`（202 Accepted 语义）。
 * - 工具定义见 platform-mcp.tools.ts：inputSchema 为 zod schema（tools/list
 *   派生成 JSON Schema，tools/call 用 safeParse 校验），handler 透传 workerId。
 */
@ApiTags('platform-mcp')
@Controller('platform-mcp')
export class PlatformMcpController {
  private readonly tools: readonly PlatformMcpTool[];

  constructor(
    private readonly service: PlatformMcpService,
    private readonly toolPermission: PlatformToolPermissionService,
    private readonly prisma: PrismaService,
  ) {
    this.tools = buildPlatformMcpTools(service);
  }

  private readonly logger = new Logger(PlatformMcpController.name);

  @Public()
  @UseGuards(WorkerTokenGuard)
  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary:
      '平台 MCP Streamable HTTP 端点（X-Worker-Token 鉴权，initialize/tools/list/call）',
  })
  async handle(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: unknown,
  ): Promise<void> {
    const workerId = String(req.headers[WORKER_ID_HEADER] ?? '');
    // 预算自述头（is_0000000001 问题 4 / T7-C2）：把**服务端实际生效**的各层超时值回给
    // 调用方，使「-32001 到底断在哪一层」不必靠猜。必须在任何写响应体之前挂（含心跳接管
    // 路径，否则首帧已发头就补不上了），且对 curl 等非 MCP 客户端同样可见。
    // **无条件挂在所有 platform-mcp 响应上**（不分方法/工具，含 notification 与错误帧）：
    // 它的读者是排障的人，鉴权/入参失败时最需要知道各层预算是多少。值恒为服务端常量，
    // 不含任何入参 ⇒ 不构成信息泄露面。
    res.setHeader(
      SECRET_COMMAND_BUDGET_HEADER,
      secretCommandBudgetHeaderValue(),
    );
    // MCP 客户端断开探测：响应未写完就关闭（客户端超时/断连）→ abort 工具 handler
    // 的 ctx.signal。阻塞式工具（secret_command）凭此在执行前取消 pending 问题，
    // 防止「客户端已放弃等待、命令仍被执行」的幽灵执行。
    //
    // 局限（务必知悉，`client_wait` 层的语义来源）：MCP SDK 客户端**等待超时**只
    // 放弃等待、**不关闭底层 HTTP 连接**，此处收不到信号 → 请求继续存活、命令照常
    // 执行，而调用方已拿到与事实相反的失败。该态不可由服务端消除，只能靠工具描述
    // 的「超时后先复核目标状态、禁止立即重发」+ 409 实时状态兜底。
    const disconnect = new AbortController();
    const onDisconnect = (): void => {
      if (!res.writableEnded) {
        disconnect.abort();
      }
    };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);
    // MCP 通知契约：无 id 请求 → 202 Accepted（正文仍由本方法写出）
    const message = body as { id?: unknown } | null | undefined;
    const isNotification =
      !!message && typeof message === 'object' && message.id === undefined;
    if (isNotification) {
      res.status(202);
    }

    let out: unknown;
    let heartbeated = false;
    try {
      // M2：在 worker 所属空间上下文内分发 MCP 调用——工具 handler 内的 Prisma
      // 读写与归属校验（assertWorkerTask/Team、chat_history/doclib 等）自动收敛到
      // 该空间，避免「按 taskId 直查」跨空间读到别人的数据。
      const tenant = await this.resolveWorkerTenant(workerId);
      out = runWithTenant(tenant, () =>
        this.dispatch(body, workerId, disconnect.signal),
      );
      if (out instanceof Promise) {
        // 只有阻塞式 tools/call 会走到这里：handler 挂起期间按 ≤60s 在响应上写
        // SSE 注释心跳，避免 opencode 客户端把零字节长连接当作空闲超时 abort。
        const held = await this.awaitWithHeartbeat(
          out,
          res,
          acceptsEventStream(req),
        );
        out = held.body;
        heartbeated = held.heartbeated;
      }
    } catch (err) {
      if (res.headersSent) {
        // 心跳已接管响应：错误必须以 JSON-RPC SSE 帧收尾，客户端仍可解析。
        this.endWithJsonRpcFrame(
          res,
          this.error(
            messageId(body),
            ERROR_INTERNAL_ERROR,
            this.toErrorMessage(err),
          ),
        );
        return;
      }
      throw err;
    }

    if (heartbeated) {
      this.endWithJsonRpcFrame(res, out);
      return;
    }
    // 未触发心跳的请求保持原语义：整体 JSON-RPC 正文（curl / Accept:* 客户端可直接 JSON.parse）
    res.json(out);
  }

  /**
   * 阻塞 tools/call 等待器：handler pending 期间，若客户端声明接受
   * text/event-stream（opencode MCP 客户端为 `application/json, text/event-stream`，
   * curl 默认通配 Accept 不含该类型），每 ≤ MCP_HEARTBEAT_INTERVAL_MS 在响应上
   * 写一条 SSE 注释帧。首次心跳才切换响应头，因此快速返回的请求（含非阻塞
   * 流量）完全不受影响；未声明 event-stream 的客户端永不写心跳，正文仍是纯 JSON。
   */
  private async awaitWithHeartbeat(
    pending: Promise<unknown>,
    res: Response,
    enabled: boolean,
  ): Promise<{ body: unknown; heartbeated: boolean }> {
    if (!enabled) {
      return { body: await pending, heartbeated: false };
    }
    let heartbeated = false;
    const timer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      if (!heartbeated) {
        heartbeated = true;
        res.status(200);
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
      }
      res.write(`: vteam-mcp-heartbeat ${Date.now()}\n\n`);
    }, MCP_HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    const stop = (): void => clearInterval(timer);
    res.on('close', stop);
    try {
      return { body: await pending, heartbeated };
    } finally {
      stop();
      res.off('close', stop);
    }
  }

  /** 心跳接管后的收尾：JSON-RPC 结果以单条 SSE data 帧写出并结束流。 */
  private endWithJsonRpcFrame(res: Response, payload: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      res.end();
    } catch {
      // 客户端已断开：忽略（断开语义由 AbortSignal 路径处理）
    }
  }

  /**
   * MCP Streamable HTTP 仅实现 POST 请求-响应模式：GET（opencode 等客户端的
   * SSE 流探测，accept: text/event-stream）不支持，返回 405 Method Not Allowed。
   * 客户端收到 405 后自动回退 POST JSON-RPC 模式（与先前 404 的回退行为一致，
   * 但语义正确，避免 404 探测噪音）。
   */
  @Public()
  @UseGuards(WorkerTokenGuard)
  @Get()
  @HttpCode(405)
  @ApiOperation({
    summary:
      '平台 MCP 端点仅支持 POST（JSON-RPC over HTTP），GET（SSE 流）返回 405',
  })
  methodNotAllowed(): { code: string; message: string } {
    return {
      code: 'METHOD_NOT_ALLOWED',
      message: '仅支持 POST（JSON-RPC over HTTP）',
    };
  }

  /**
   * JSON-RPC 分发入口（幂等、纯函数式，无副作用）。
   * - 缺 id → notification → 202 Accepted 语义（响应体 {accepted:true}）
   * - 其余按 method 走 initialize / tools/list / tools/call / 未知 method
   */
  /**
   * 解析 MCP 调用方 worker 的租户上下文。
   * 未携带/未注册 workerId → 默认空间（保持旧行为可用）；已注册 → 该 worker 归属空间。
   */
  private async resolveWorkerTenant(workerId: string): Promise<TenantContext> {
    if (!workerId) {
      return { workspaceId: TENANT_WORKSPACE_ID.DEFAULT, mode: 'request' };
    }
    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
      select: { workspaceId: true },
    });
    return {
      workspaceId: worker?.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT,
      mode: 'request',
    };
  }

  private async resolveMetaSeat(
    workerId: string,
    params: unknown,
  ): Promise<{ seatId: string; sessionId: string } | null> {
    const meta =
      params && typeof params === 'object'
        ? ((params as { _meta?: Record<string, unknown> })._meta ?? undefined)
        : undefined;
    const engineSessionId = readEngineSessionId(meta);
    if (!engineSessionId) {
      return null;
    }
    const select = {
      id: true,
      workerId: true,
      teamMemberId: true,
      memberId: true,
      teamId: true,
    } as const;
    // 与 mcp-proxy.user-resolver 同口径：opencode 给引擎会话 id（ses_），
    // 也有集成直接给平台主键（s_）；两种都接受。
    const session = engineSessionId.startsWith('s_')
      ? await this.prisma.session.findFirst({
          where: { id: engineSessionId },
          select,
        })
      : await this.prisma.session.findFirst({
          where: { instanceRef: engineSessionId },
          orderBy: { updatedAt: 'desc' },
          select,
        });
    if (!session) {
      this.logger.warn(
        `[platform-mcp] _meta 会话 ${engineSessionId} 未映射到平台会话（保持参数链路）`,
      );
      return null;
    }
    // 归属校验：会话属于别的 worker 时不采信（workerId 为空 = 历史未绑定，放行同 mcp-proxy）。
    if (session.workerId && session.workerId !== workerId) {
      this.logger.warn(
        `[platform-mcp] _meta 会话 ${session.id} 属于 worker ${session.workerId}，非本 worker ${workerId}（不采信）`,
      );
      return null;
    }
    let seatId = session.teamMemberId ?? null;
    if (!seatId && session.memberId) {
      const seat = await this.prisma.teamMember.findFirst({
        where: {
          memberId: session.memberId,
          ...(session.teamId ? { teamId: session.teamId } : {}),
        },
        select: { id: true },
      });
      seatId = seat?.id ?? null;
    }
    if (!seatId) {
      return null;
    }
    return { seatId, sessionId: session.id };
  }

  private dispatch(
    body: unknown,
    workerId: string,
    signal: AbortSignal,
  ): unknown {
    const message = body as
      | { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown }
      | null
      | undefined;

    if (!message || typeof message !== 'object') {
      return this.error(undefined, -32600, 'Invalid Request');
    }
    if (message.id === undefined) {
      return { accepted: true };
    }

    switch (message.method) {
      case 'initialize':
        return this.initialize(message.id);
      case 'tools/list':
        return this.toolsList(message.id);
      case 'tools/call':
        return this.toolsCall(message.id, message.params, workerId, signal);
      default:
        return this.error(
          message.id,
          ERROR_METHOD_NOT_FOUND,
          `Method not found: ${String(message.method)}`,
        );
    }
  }

  /** initialize：返回协议版本 + 能力声明 + server 标识（对齐 SDK 默认 capabilities）。 */
  private initialize(id: unknown): unknown {
    return this.result(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: PLATFORM_MCP_SERVER_NAME,
        version: PLATFORM_MCP_SERVER_VERSION,
      },
    });
  }

  /** tools/list：返回工具清单（inputSchema 由 zod shape 派生为 JSON Schema）。 */
  private toolsList(id: unknown): unknown {
    return this.result(id, {
      tools: this.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: zodObjectToJsonSchema(tool.inputSchema),
      })),
    });
  }

  /**
   * tools/call：校验工具名（未知 → -32602）→ zod.safeParse(arguments)（失败 →
   * -32602 含 zod message）→ 双空上下文回填（task-11：taskId/teamId 双空时按
   * worker 最近会话合并 ids，权限门与 handler 均见回填后参数）→ 权限门
   * （-32003）→ handler 调用。handler 结果经 JSON.stringify 包成 text 内容
   * （与 SDK 工具调用结果契约一致）。
   */
  private async toolsCall(
    id: unknown,
    params: unknown,
    workerId: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const name =
      params && typeof params === 'object'
        ? (params as { name?: unknown }).name
        : undefined;
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) {
      return this.error(
        id,
        ERROR_INVALID_PARAMS,
        `Unknown tool: ${String(name)}`,
      );
    }

    const argumentsValue =
      params && typeof params === 'object'
        ? (params as { arguments?: unknown }).arguments
        : undefined;
    const parsed = tool.inputSchema.safeParse(argumentsValue);
    if (!parsed.success) {
      return this.error(
        id,
        ERROR_INVALID_PARAMS,
        z.prettifyError(parsed.error),
      );
    }

    try {
      const input = parsed.data as {
        taskId?: string;
        teamId?: string;
        selfInstanceId?: string;
        selfSessionId?: string;
        completion?: {
          targetInstanceId: string;
          type?: 'answer';
          stage?: 'process' | 'end';
        };
      };
      // 恒放行白名单（只读自省 tool_schema/my_groups + 平台自助 feedback_*）
      // **不参与归属/授权链路**：它们没有 taskId/teamId，归属解析必然回退到 worker
      // 最近会话（可能是无成员的会话）而误 403；且都不读写业务数据（feedback_* 只写
      // 平台反馈池）⇒ 跳过身份解析与岗位门（岗位门内另有同名白名单兜底）。
      // 调用方身份由 handler 经 selfSessionId/selfInstanceId best-effort 自解析。
      const alwaysAllowTool = PLATFORM_MCP_ALWAYS_ALLOW_TOOLS.includes(
        tool.name,
      );
      /**
       * `_meta` 会话身份（opencode v2 每次 tools/call 带 `ai.opencode/sessionID`，
       * 与 mcp-proxy 同一机制）：引擎会话 id → 平台 Session（instance_ref / s_ 主键）
       * → 席位。
       *
       * 命中时**以它为准**覆盖 agent 传入的 selfInstanceId，并丢弃 selfSessionId：
       * 这两个参数由模型填写，可能抄到别人的 id（线上事故：开发者-1 的回合传了
       * 项目经理的 tmm_/s_，工具于是如实返回项目经理资料）；`_meta` 由引擎注入，
       * 且会话必须属于本 worker，可信度与 worker token 同级（MCP 安全实践：
       * `_meta` 只作路由，认证仍由 worker token 完成）。
       *
       * dsh 的 MCP 客户端默认不发 `_meta` → metaSeat 为 null，保持既有参数链路。
       */
      const metaSeat = await this.resolveMetaSeat(workerId, params);
      if (
        metaSeat &&
        input.selfInstanceId &&
        input.selfInstanceId !== metaSeat.seatId
      ) {
        this.logger.warn(
          `[platform-mcp] _meta 身份归一：忽略 agent 传入的 selfInstanceId=${input.selfInstanceId}，以会话 ${metaSeat.sessionId} 的席位 ${metaSeat.seatId} 为准（tool=${tool.name}）`,
        );
      }
      if (metaSeat) {
        input.selfInstanceId = metaSeat.seatId;
        // 同时换成**正确的**会话 id（s_ 主键）：my_groups/my_profile 等工具内部还会
        // 用它做二次解析，删掉反而让它们回退推断；给对的值才是真的「自动记录」。
        input.selfSessionId = metaSeat.sessionId;
      }
      let fromFallback = false;
      if (!alwaysAllowTool) {
        /**
         * `selfSessionId` → 成员 id（2026-11-17）。
         *
         * opencode 不向 MCP 透传会话身份（上游 #6279/#45997 未实现），请求头只能承载
         * worker 级常量 ⇒ 会话级身份由 agent 带入（系统提示已注入 sessionId）。
         *
         * 解析出的成员直接回填到 `selfInstanceId`（mbr_），后续归属校验、权限门、
         * 落库全部复用既有链路，无需在 20+ 个工具里各改一遍签名。
         *
         * 首次新会话（会话已建但未绑成员）：同时传 selfInstanceId 即就地绑定。
         */
        const sessionRef = metaSeat ? '' : (input.selfSessionId ?? '').trim();
        if (sessionRef) {
          const bySession = await this.service.resolveMemberBySession(
            sessionRef,
            { bindMemberId: input.selfInstanceId },
          );
          if (!bySession) {
            throw new ForbiddenException({
              code: PLATFORM_MCP_ERRORS.FORBIDDEN,
              message:
                `无法识别会话 ${sessionRef}：平台不存在该会话 id（支持 s_ 平台主键 / ses_ 引擎会话 id）。` +
                '若这是首次会话，请改传 selfInstanceId（平台成员 id，mbr_ 前缀）。',
            });
          }
          if (!bySession.memberId) {
            throw new ForbiddenException({
              code: PLATFORM_MCP_ERRORS.FORBIDDEN,
              message:
                `会话 ${sessionRef} 尚未绑定平台成员。` +
                '请同时传 selfInstanceId（平台成员 id，mbr_ 前缀），平台会把它绑定到该会话。',
            });
          }
          const explicit = (input.selfInstanceId ?? '').trim();
          if (explicit.startsWith('mbr_') && explicit !== bySession.memberId) {
            throw new ForbiddenException({
              code: PLATFORM_MCP_ERRORS.FORBIDDEN,
              message:
                `selfSessionId 推断出的成员（${bySession.memberId}）与 selfInstanceId（${explicit}）不一致，` +
                '拒绝以模糊身份调用。两者只传其一，或保持相同成员。',
            });
          }
          input.selfInstanceId = bySession.memberId;
        }
        // 回填前先记录「调用方是否显式传了上下文」——input 是 parsed.data 的同一引用，
        // 回填写入会就地改写它，故必须在此刻快照。
        fromFallback = !input.taskId && !input.teamId;
        const resolved = await this.service.resolveToolCallerWithContext(
          { workerId },
          input,
        );
        if (!input.taskId && resolved.taskId) input.taskId = resolved.taskId;
        if (!input.teamId && resolved.teamId) input.teamId = resolved.teamId;
        /**
         * 身份归一（2026-11-17）：把「成员级身份」（mbr_）折回**目标团队内的席位**（tmm_）。
         *
         * 下游 handler（issues / memories / notify_agent / 落库的 sender_instance_id）一律
         * 按「席位」语义使用 selfInstanceId —— 直接把 mbr_ 透下去会让它们拿成员 id 去查
         * team_members.id 或比 team_main_member，从而误判「不是团队成员」
         * （2026-11-17 线上 issue_create 实测：只传席位能成，带 selfSessionId 反而 403）。
         */
        if (
          input.selfInstanceId?.startsWith('mbr_') &&
          resolved.callerId &&
          resolved.callerId !== input.selfInstanceId
        ) {
          input.selfInstanceId = resolved.callerId;
        }
        await this.toolPermission.assertToolAllowed(
          resolved.callerId,
          tool.name,
        );
        // group_post 的 completion 会登记回执并触发 ACK/drain，属于 chat.notify 能力；
        // 不能只凭 chat.post 权限绕过（例如知识管理员可群发但不可主动通知）。
        if (tool.name === 'group_post' && input.completion) {
          await this.toolPermission.assertToolAllowed(
            resolved.callerId,
            'notify_agent',
          );
        }
      }
      const result = await tool.handler(
        {
          workerId,
          resolvedContext: {
            ...(input.taskId ? { taskId: input.taskId } : {}),
            ...(input.teamId ? { teamId: input.teamId } : {}),
            fromFallback,
          },
        },
        input,
        signal,
      );
      return this.result(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      });
    } catch (err) {
      const code = this.toErrorCode(err);
      return this.error(id, code, this.toErrorMessage(err));
    }
  }

  /** JSON-RPC 成功响应。 */
  private result(id: unknown, result: unknown): unknown {
    return { jsonrpc: '2.0', id, result };
  }

  /** JSON-RPC 错误响应（统一 {jsonrpc, id, error:{code, message}}）。 */
  private error(id: unknown, code: number, message: string): unknown {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  private toErrorCode(err: unknown): number {
    if (err instanceof HttpException) {
      const status = err.getStatus();
      if (status === 400) return ERROR_INVALID_PARAMS;
      if (status === 403) return -32003;
      if (status === 404) return -32004;
      if (status === 409) return -32009;
    }
    return ERROR_INTERNAL_ERROR;
  }

  private toErrorMessage(err: unknown): string {
    if (err instanceof HttpException) {
      const response = err.getResponse();
      const status = err.getStatus();
      const prefix =
        status === 403
          ? '[403]'
          : status === 409
            ? '[409]'
            : status === 400
              ? '[400]'
              : '';
      let msg: string;
      if (
        response &&
        typeof response === 'object' &&
        'message' in response &&
        typeof (response as { message?: unknown }).message === 'string'
      ) {
        msg = (response as { message: string }).message;
      } else {
        msg = err.message;
      }
      const code =
        response && typeof response === 'object' && 'code' in response
          ? ` ${(response as { code?: string }).code}`
          : '';
      // 前缀 + `CODE message` 契约**逐字不变**（其他 spec 断言它），details 只追加在尾部。
      const base = `${prefix}${code} ${msg}`.trim();
      return `${base}${this.detailsSuffix(response)}`;
    }
    if (err instanceof Error) {
      return err.message;
    }
    return String(err);
  }

  /**
   * 结构化 `details` 的追加串（Fix 1）：`[409]CODE message | current=… action=… allowedActions=…`。
   *
   * - 状态机错误码（`ISSUE_INVALID_TRANSITION` / `TASK_INVALID_TRANSITION`）⇒ 先用迁移表
   *   补出 `allowedActions` 与 `allowedTo`（当前态的**全部**合法动作及其去向）⇒ 调用方在
   *   这一次响应里就能改对动作，不必再猜或二次往返。
   * - 其余 `details` ⇒ 紧凑 JSON（`details=…`），保持通用可读。
   * - 两者都截断到 `MAX_ERROR_DETAILS_CHARS`（`…` 收尾）：报文有界，不随载荷膨胀。
   */
  private detailsSuffix(response: unknown): string {
    if (!response || typeof response !== 'object' || !('details' in response)) {
      return '';
    }
    const details = (response as { details?: unknown }).details;
    if (!details || typeof details !== 'object' || Array.isArray(details)) {
      return '';
    }
    const code = (response as { code?: unknown }).code;
    const table =
      typeof code === 'string' ? TRANSITION_TABLES[code] : undefined;
    let text: string;
    if (table) {
      const record = details as Record<string, unknown>;
      const { actions, to } = legalActionsFor(table, record.current);
      const parts: string[] = [];
      for (const key of ['current', 'action', 'from', 'to']) {
        if (key in record) {
          parts.push(`${key}=${renderDetailValue(record[key])}`);
        }
      }
      parts.push(`allowedActions=${renderDetailValue(actions)}`);
      if (actions.length > 0) {
        parts.push(`allowedTo=${JSON.stringify(to)}`);
      }
      // 未知的额外 detail 键也不丢：稳定追加在尾部（顺序 = 原对象键序）。
      for (const [key, value] of Object.entries(record)) {
        if (
          ![
            'current',
            'action',
            'from',
            'to',
            'allowedActions',
            'allowedTo',
          ].includes(key)
        ) {
          parts.push(`${key}=${renderDetailValue(value)}`);
        }
      }
      text = parts.join(' ');
    } else {
      text = `details=${JSON.stringify(details)}`;
    }
    const bounded =
      text.length > MAX_ERROR_DETAILS_CHARS
        ? `${text.slice(0, MAX_ERROR_DETAILS_CHARS - 1)}…`
        : text;
    return ` | ${bounded}`;
  }
}
