import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** 一次 MCP 调用解析出的 vteam 会话与用户。 */
export interface ResolvedMcpCaller {
  sessionId: string;
  userId: string;
}

/**
 * 把引擎 sessionID 映射到 vteam 会话与用户。
 *
 * 解析顺序：
 * 1. task 模式：Task.createdBy；
 * 2. team 模式：当前 running 的 SessionTurn → Message.senderId；
 * 3. 兜底：TeamMember.memberId → Member.createdBy；再兜底 Session.memberId。
 *
 * 只做归属校验与身份解析，不信任 `_meta` 本身：worker token 由 controller 校验，
 * 这里再校验 session 属于该 worker/空间。
 */
@Injectable()
export class McpProxyUserResolver {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(input: {
    engineSessionId: string;
    workerId: string;
    workspaceId: string;
  }): Promise<ResolvedMcpCaller | null> {
    // _meta 可能来自两种客户端：
    // - opencode：ses_…（引擎会话 id，落 sessions.instance_ref）
    // - 有的集成/平台工具：s_…（vteam 会话主键）
    // 两种都接受，再统一做空间/worker 归属校验。
    const session = input.engineSessionId.startsWith('s_')
      ? await this.prisma.session.findFirst({
          where: {
            id: input.engineSessionId,
            workspaceId: input.workspaceId,
          },
        })
      : await this.prisma.session.findFirst({
          where: {
            instanceRef: input.engineSessionId,
            workspaceId: input.workspaceId,
          },
          orderBy: { updatedAt: 'desc' },
        });
    if (!session) {
      return null;
    }
    if (session.workerId && session.workerId !== input.workerId) {
      return null;
    }

    // 1. 当前运行轮次的消息发送者：谁在这个会话里发起了这轮，就用谁的身份。
    //    必须优先于 task.createdBy：任务通常由管理员创建，但实际对话/调用的是普通用户。
    //    轮次结束后 Agent 仍可能继续调用 MCP（异步续跑），故 running 缺失时取
    //    最近一个**已结束**轮次；绝不取 pending（那是还没执行的新一轮，不能顶掉当前轮）。
    const runningTurn = await this.prisma.sessionTurn.findFirst({
      where: { sessionId: session.id, status: 'running' },
      orderBy: { seq: 'desc' },
      select: { messageId: true },
    });
    const lastFinishedTurn =
      runningTurn ??
      (await this.prisma.sessionTurn.findFirst({
        where: {
          sessionId: session.id,
          status: { in: ['done', 'failed', 'cancelled', 'expired'] },
        },
        orderBy: { seq: 'desc' },
        select: { messageId: true },
      }));
    if (lastFinishedTurn?.messageId) {
      const message = await this.prisma.message.findUnique({
        where: { id: lastFinishedTurn.messageId },
        select: { senderId: true, senderType: true },
      });
      if (message?.senderId && message.senderType === 'user') {
        return { sessionId: session.id, userId: message.senderId };
      }
    }

    // 2. 团队级固定身份（兜底）：仅在无 running 轮次时使用，避免覆盖活跃用户。
    const teamId = session.teamId ?? session.currentTeamId;
    if (teamId) {
      const team = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { mcpIdentityUserId: true },
      });
      const fixedUserId = team?.mcpIdentityUserId;
      if (fixedUserId) {
        const fixedUser = await this.prisma.user.findUnique({
          where: { id: fixedUserId },
          select: { id: true, enabled: true },
        });
        if (fixedUser?.enabled) {
          return { sessionId: session.id, userId: fixedUser.id };
        }
      }
    }

    // 3. task 模式兜底：任务创建者
    if (session.taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: session.taskId },
        select: { createdBy: true },
      });
      if (task?.createdBy) {
        return { sessionId: session.id, userId: task.createdBy };
      }
    }

    // 4. 兜底：席位对应的 member 创建者，再兜底 session.memberId
    const memberId = session.memberId;
    if (memberId) {
      const member = await this.prisma.member.findUnique({
        where: { id: memberId },
        select: { createdBy: true },
      });
      if (member?.createdBy) {
        return { sessionId: session.id, userId: member.createdBy };
      }
    }
    if (session.teamMemberId) {
      const seat = await this.prisma.teamMember.findUnique({
        where: { id: session.teamMemberId },
        select: { memberId: true },
      });
      if (seat?.memberId) {
        const member = await this.prisma.member.findUnique({
          where: { id: seat.memberId },
          select: { createdBy: true },
        });
        if (member?.createdBy) {
          return { sessionId: session.id, userId: member.createdBy };
        }
      }
    }

    return null;
  }
}
