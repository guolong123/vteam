import { PrismaService } from '../prisma/prisma.service';
import { McpProxyUserResolver } from './mcp-proxy.user-resolver';

describe('McpProxyUserResolver', () => {
  const prisma = {
    session: { findFirst: jest.fn() },
    task: { findUnique: jest.fn() },
    sessionTurn: { findFirst: jest.fn() },
    message: { findUnique: jest.fn() },
    member: { findUnique: jest.fn() },
    teamMember: { findUnique: jest.fn() },
    team: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  const resolver = new McpProxyUserResolver(prisma as unknown as PrismaService);

  beforeEach(() => jest.clearAllMocks());

  it('task 模式：用 Task.createdBy', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: 't_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.task.findUnique.mockResolvedValue({ createdBy: 'u_a' });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_a' });
  });

  it('_meta 传平台 s_ 主键：按 Session.id 查，而不是 instanceRef', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: 't_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst.mockResolvedValue(null);
    prisma.task.findUnique.mockResolvedValue({ createdBy: 'u_a' });

    await expect(
      resolver.resolve({
        engineSessionId: 's_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_a' });
    expect(prisma.session.findFirst).toHaveBeenCalledWith({
      where: { id: 's_1', workspaceId: 'ws_a' },
    });
  });

  it('轮次已结束：取最近已结束轮次的用户，而不是 task.createdBy', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: 't_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst
      .mockResolvedValueOnce(null) // 无 running
      .mockResolvedValueOnce({ messageId: 'msg_done' }); // 最近已结束
    prisma.message.findUnique.mockResolvedValue({
      senderId: 'u_done',
      senderType: 'user',
    });
    prisma.task.findUnique.mockResolvedValue({ createdBy: 'u_admin' });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_done' });
  });

  it('task 模式有 running 轮次：优先当前消息发送者，而不是 Task.createdBy', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: 't_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst.mockResolvedValue({ messageId: 'msg_1' });
    prisma.message.findUnique.mockResolvedValue({
      senderId: 'u_member',
      senderType: 'user',
    });
    prisma.task.findUnique.mockResolvedValue({ createdBy: 'u_admin' });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_member' });
  });

  it('无 running 轮次：团队固定身份优先于 task 创建者', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: 't_1',
      teamId: 'tm_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst.mockResolvedValue(null);
    prisma.team.findUnique.mockResolvedValue({ mcpIdentityUserId: 'u_fixed' });
    prisma.user.findUnique.mockResolvedValue({ id: 'u_fixed', enabled: true });
    prisma.task.findUnique.mockResolvedValue({ createdBy: 'u_admin' });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_fixed' });
  });

  it('running 轮次优先于团队固定身份', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: null,
      teamId: 'tm_1',
      workerId: 'w_1',
      memberId: null,
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst.mockResolvedValue({ messageId: 'msg_1' });
    prisma.message.findUnique.mockResolvedValue({
      senderId: 'u_member',
      senderType: 'user',
    });
    prisma.team.findUnique.mockResolvedValue({ mcpIdentityUserId: 'u_fixed' });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_member' });
  });

  it('team 模式：用当前 running 轮次的消息发送者', async () => {
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: null,
      workerId: 'w_1',
      memberId: 'mbr_1',
      teamMemberId: null,
    });
    prisma.sessionTurn.findFirst.mockResolvedValue({ messageId: 'msg_1' });
    prisma.message.findUnique.mockResolvedValue({
      senderId: 'u_b',
      senderType: 'user',
    });

    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toEqual({ sessionId: 's_1', userId: 'u_b' });
  });

  it('session 不存在或不属于该 worker → null（fail-closed）', async () => {
    prisma.session.findFirst.mockResolvedValue(null);
    await expect(
      resolver.resolve({
        engineSessionId: 'ses_x',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toBeNull();

    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      taskId: null,
      workerId: 'w_other',
    });
    await expect(
      resolver.resolve({
        engineSessionId: 'ses_1',
        workerId: 'w_1',
        workspaceId: 'ws_a',
      }),
    ).resolves.toBeNull();
  });
});
