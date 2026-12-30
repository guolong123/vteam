import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

/**
 * Swagger-MCP 域错误码（随 HttpException 响应的 code 字段返回；控制器
 * toErrorMessage 取 message 保证 agent 可读）。
 */
export const SWAGGER_MCP_ERRORS = {
  /** 权限拒绝（未授权/无实例上下文/ask 降级）。 */
  FORBIDDEN: 'FORBIDDEN',
} as const;

export type SwaggerMcpErrorCode =
  (typeof SWAGGER_MCP_ERRORS)[keyof typeof SWAGGER_MCP_ERRORS];

/** 权限校验通过后的调用方上下文（controller 透传给 handler 前的归属校验依据）。 */
export interface SwaggerMcpAuthContext {
  workerId: string;
  /** 调用方所属 Agent id（实例归属解析）。 */
  agentId: string;
  /** 调用方成员 id（团队会话 teamMemberId=tmm_，单成员单会话唯一身份）。 */
  instanceId: string;
}

/**
 * 权限点校验（阶段 2 任务 12）。
 *
 * 每个 Swagger 工具 = 一个 toolAction 权限点。tools/call 时解析调用实例 →
 * 所属 Agent。管理面 API 默认拒绝（安全默认）：调用方须经 ExecutionPolicy
 * 授权路径放行，v1 未实现按工具点的 allow 配置——未授权一律拒绝。
 *
 * 解析失败（worker 无活跃会话 / 实例缺失）→ 拒绝——无 agent 上下文时禁止匿名
 * 调用。归属校验（assertWorkerTask）：workerId + taskId → 该 worker 有绑定会话，
 * 防跨任务访问（对齐 platform-mcp 的语义）。
 */
@Injectable()
export class SwaggerMcpAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  /**
   * 工具级权限校验。返回 {agentId, instanceId} 供 controller 归属校验/透传；
   * 未授权一律抛 ForbiddenException（code=FORBIDDEN）。
   * 团队会话（teamMemberId）经团队成员解析 agent（单成员单会话唯一路径）。
   * 管理面 API 默认拒绝（安全默认，与退役前 0 行时的实际行为一致：未配置即拒绝）。
   */
  async authorize(
    workerId: string,
    toolName: string,
  ): Promise<SwaggerMcpAuthContext> {
    if (!workerId) {
      await this.auditLogs.recordSecurityBestEffort({
        actorType: 'worker',
        actorId: 'unknown',
        action: 'auth.mcp.swagger.denied',
        severity: 'warning',
        target: `tool:${toolName}`,
        summary: 'Swagger MCP 鉴权拒绝（缺少 worker id）',
        metadata: { reason: 'missing_worker_id', tool: toolName },
      });
      throw new ForbiddenException({
        code: SWAGGER_MCP_ERRORS.FORBIDDEN,
        message: '缺少 x-worker-id header',
      });
    }

    const session = await this.prisma.session.findFirst({
      where: { workerId, status: 'running' },
      select: { teamMemberId: true },
    });
    if (!session || !session.teamMemberId) {
      await this.auditLogs.recordSecurityBestEffort({
        actorType: 'worker',
        actorId: workerId,
        action: 'auth.mcp.swagger.denied',
        severity: 'warning',
        target: `tool:${toolName}`,
        summary: 'Swagger MCP 鉴权拒绝（无法解析调用实例上下文）',
        metadata: { reason: 'context_unresolved', tool: toolName, workerId },
      });
      throw new ForbiddenException({
        code: SWAGGER_MCP_ERRORS.FORBIDDEN,
        message: '无法解析调用实例上下文',
      });
    }

    let agentId: string | null = null;
    let instanceId: string | null = null;
    if (session.teamMemberId) {
      const member = await this.prisma.teamMember.findUnique({
        where: { id: session.teamMemberId },
        select: { agentId: true },
      });
      if (!member) {
        await this.auditLogs.recordSecurityBestEffort({
          actorType: 'worker',
          actorId: workerId,
          action: 'auth.mcp.swagger.denied',
          severity: 'warning',
          target: `tool:${toolName}`,
          summary: 'Swagger MCP 鉴权拒绝（成员不存在）',
          metadata: { reason: 'member_not_found', tool: toolName, workerId },
        });
        throw new ForbiddenException({
          code: SWAGGER_MCP_ERRORS.FORBIDDEN,
          message: '无法解析调用实例上下文',
        });
      }
      agentId = member.agentId;
      instanceId = session.teamMemberId;
    }
    if (!agentId || !instanceId) {
      await this.auditLogs.recordSecurityBestEffort({
        actorType: 'worker',
        actorId: workerId,
        action: 'auth.mcp.swagger.denied',
        severity: 'warning',
        target: `tool:${toolName}`,
        summary: 'Swagger MCP 鉴权拒绝（无法解析 agent/instance）',
        metadata: { reason: 'agent_unresolved', tool: toolName, workerId },
      });
      throw new ForbiddenException({
        code: SWAGGER_MCP_ERRORS.FORBIDDEN,
        message: '无法解析调用实例上下文',
      });
    }

    // 管理面 API 默认拒绝（安全默认）：per-agent tool effect 机制已退役，
    // 权限唯一来源为 ExecutionPolicy；v1 按工具点的 allow 配置未实现，
    // 此处保持拒绝（与退役前 0 行时的实际行为一致）。
    await this.auditLogs.recordSecurityBestEffort({
      actorType: 'worker',
      actorId: workerId,
      action: 'auth.mcp.swagger.denied',
      severity: 'warning',
      target: `tool:${toolName}`,
      summary: 'Swagger MCP 工具调用被拒绝（未授权）',
      metadata: {
        reason: 'not_authorized',
        tool: toolName,
        workerId,
        agentId,
        instanceId,
      },
    });
    throw new ForbiddenException({
      code: SWAGGER_MCP_ERRORS.FORBIDDEN,
      message: `工具 ${toolName} 未授权，请联系管理员配置 ExecutionPolicy`,
    });
  }

  /**
   * taskId 归属校验：该 worker 有绑定该任务的 Session（任务会话），或绑定该任务
   * 所属团队的团队会话，才放行。无绑定 → 拒绝（防跨任务访问，安全不降级）。
   */
  async assertWorkerTask(workerId: string, taskId: string): Promise<void> {
    if (!workerId) {
      await this.auditLogs.recordSecurityBestEffort({
        actorType: 'worker',
        actorId: 'unknown',
        action: 'auth.mcp.swagger.denied',
        severity: 'warning',
        target: `task:${taskId}`,
        summary: 'Swagger MCP 任务归属校验拒绝（缺少 worker id）',
        metadata: { reason: 'missing_worker_id', taskId },
      });
      throw new ForbiddenException({
        code: SWAGGER_MCP_ERRORS.FORBIDDEN,
        message: '缺少 x-worker-id header',
      });
    }
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    const session = await this.prisma.session.findFirst({
      where: {
        workerId,
        OR: [{ taskId }, ...(task?.teamId ? [{ teamId: task.teamId }] : [])],
      },
      select: { id: true },
    });
    if (!session) {
      await this.auditLogs.recordSecurityBestEffort({
        actorType: 'worker',
        actorId: workerId,
        action: 'auth.mcp.swagger.denied',
        severity: 'warning',
        target: `task:${taskId}`,
        summary: 'Swagger MCP 任务归属校验拒绝（跨任务/无会话）',
        metadata: { reason: 'task_not_owned', taskId, workerId },
      });
      throw new ForbiddenException({
        code: SWAGGER_MCP_ERRORS.FORBIDDEN,
        message: '该 worker 无此任务会话，禁止跨任务访问',
      });
    }
  }
}
