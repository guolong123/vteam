import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import {
  ExternalQuestionLedgerService,
  buildExternalQuestionListBlock,
} from './external-question-ledger.service';

describe('ExternalQuestionLedgerService（外部用户待应答账本）', () => {
  let service: ExternalQuestionLedgerService;
  let prisma: {
    externalQuestion: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
  };
  let idGen: { nextId: jest.Mock };

  beforeEach(async () => {
    prisma = {
      externalQuestion: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn(),
      },
    };
    idGen = { nextId: jest.fn().mockResolvedValue('eq_0000000001') };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExternalQuestionLedgerService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
        { provide: ConfigService, useValue: { get: jest.fn(() => undefined) } },
      ],
    }).compile();

    service = module.get(ExternalQuestionLedgerService);
  });

  describe('recordInbound', () => {
    it('eu_ 目录指针优先作为 senderKey，并按 messageId|seat 组幂等键', async () => {
      prisma.externalQuestion.create.mockResolvedValue({ id: 'eq_1' });

      const id = await service.recordInbound({
        teamId: 'tm_1',
        channelId: 'c_1',
        messageId: 'm_1',
        toInstanceId: 'tmm_main',
        senderName: '郭龙',
        externalUserId: 'eu_1',
        externalUserIdRaw: 'guolong',
        bodyPreview: '请问部署怎么配',
      });

      expect(id).toBe('eq_1');
      const data = prisma.externalQuestion.create.mock.calls[0][0].data;
      expect(data.senderKey).toBe('eu_1');
      expect(data.dedupKey).toBe('m_1|tmm_main');
      expect(data.status).toBe('pending');
      expect(data.senderName).toBe('郭龙');
    });

    it('无目录时回退 id:<userid>，再回退 name:<展示名>', async () => {
      prisma.externalQuestion.create.mockResolvedValue({ id: 'eq_1' });
      await service.recordInbound({
        teamId: 'tm_1',
        channelId: 'c_1',
        messageId: 'm_1',
        toInstanceId: 'tmm_main',
        senderName: '郭龙',
        externalUserIdRaw: 'guolong',
        bodyPreview: 'x',
      });
      expect(
        prisma.externalQuestion.create.mock.calls[0][0].data.senderKey,
      ).toBe('id:guolong');

      await service.recordInbound({
        teamId: 'tm_1',
        channelId: 'c_1',
        messageId: 'm_2',
        toInstanceId: 'tmm_main',
        senderName: '路人甲',
        bodyPreview: 'x',
      });
      expect(
        prisma.externalQuestion.create.mock.calls[1][0].data.senderKey,
      ).toBe('name:路人甲');
    });

    it('P2002（同消息同席位重投）→ null，不覆盖既有行', async () => {
      prisma.externalQuestion.create.mockRejectedValue({ code: 'P2002' });
      const id = await service.recordInbound({
        teamId: 'tm_1',
        channelId: 'c_1',
        messageId: 'm_1',
        toInstanceId: 'tmm_main',
        senderName: '郭龙',
        bodyPreview: 'x',
      });
      expect(id).toBeNull();
      expect(prisma.externalQuestion.update).not.toHaveBeenCalled();
    });
  });

  describe('listPending', () => {
    it('只查 pending，按到达顺序，带团队/席位过滤与上限', async () => {
      prisma.externalQuestion.findMany.mockResolvedValue([]);
      await service.listPending({
        teamId: 'tm_1',
        toInstanceId: 'tmm_main',
        limit: 5,
      });
      expect(prisma.externalQuestion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: 'pending',
            teamId: 'tm_1',
            toInstanceId: 'tmm_main',
          },
          orderBy: { createdAt: 'asc' },
          take: 5,
        }),
      );
    });

    it('读失败返回空数组（不阻断分派）', async () => {
      prisma.externalQuestion.findMany.mockRejectedValue(new Error('db down'));
      await expect(service.listPending({ teamId: 'tm_1' })).resolves.toEqual(
        [],
      );
    });
  });

  describe('settleByReply', () => {
    it('正文精确引用消息 id → quoted 销账（只销命中行）', async () => {
      prisma.externalQuestion.updateMany.mockResolvedValue({ count: 2 });
      const res = await service.settleByReply({
        teamId: 'tm_1',
        responderInstanceId: 'tmm_main',
        text: '关于 m_0000000012 和 m_0000000013：已处理',
        answeredMessageId: 'm_99',
      });
      expect(res.settled).toBe(2);
      expect(prisma.externalQuestion.updateMany).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_1',
          toInstanceId: 'tmm_main',
          messageId: { in: ['m_0000000012', 'm_0000000013'] },
          status: 'pending',
        },
        data: expect.objectContaining({
          status: 'answered',
          settledReason: 'quoted',
          answeredMessageId: 'm_99',
        }),
      });
    });

    it('无引用时按 replyToUser 销该发送者最早一条（named，一次一条）', async () => {
      prisma.externalQuestion.findFirst.mockResolvedValue({ id: 'eq_1' });
      const res = await service.settleByReply({
        teamId: 'tm_1',
        responderInstanceId: 'tmm_main',
        text: '郭龙，你的问题解决了',
        replyToUser: '郭龙',
      });
      expect(res.settled).toBe(1);
      expect(prisma.externalQuestion.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'pending',
            toInstanceId: 'tmm_main',
            OR: expect.arrayContaining([{ senderName: '郭龙' }]),
          }),
          orderBy: { createdAt: 'asc' },
        }),
      );
      expect(prisma.externalQuestion.update).toHaveBeenCalledWith({
        where: { id: 'eq_1' },
        data: expect.objectContaining({
          status: 'answered',
          settledReason: 'named',
        }),
      });
    });

    it('既无引用也无对象 → 不销账', async () => {
      const res = await service.settleByReply({
        teamId: 'tm_1',
        responderInstanceId: 'tmm_main',
        text: '好的收到',
      });
      expect(res.settled).toBe(0);
      expect(prisma.externalQuestion.updateMany).not.toHaveBeenCalled();
      expect(prisma.externalQuestion.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('到期推进', () => {
    it('markNudged：计数 +1、记时间、顺延窗口', async () => {
      await service.markNudged('eq_1', new Date('2026-12-21T00:00:00Z'));
      const call = prisma.externalQuestion.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'eq_1' });
      expect(call.data.nudgeCount).toEqual({ increment: 1 });
      expect(call.data.lastNudgedAt).toEqual(new Date('2026-12-21T00:00:00Z'));
      expect(call.data.expiresAt.getTime()).toBeGreaterThan(
        new Date('2026-12-21T00:00:00Z').getTime(),
      );
    });

    it('markExpired：置 expired 并留审计原因', async () => {
      const now = new Date('2026-12-21T00:00:00Z');
      await service.markExpired('eq_1', now);
      expect(prisma.externalQuestion.update).toHaveBeenCalledWith({
        where: { id: 'eq_1' },
        data: {
          status: 'expired',
          settledReason: 'expired',
          settledAt: now,
        },
      });
    });
  });
});

describe('buildExternalQuestionListBlock（C：带序号问题清单）', () => {
  it('空清单 → 空串（不注入）', () => {
    expect(buildExternalQuestionListBlock([])).toBe('');
  });

  it('按到达顺序编号，带消息 id 与发送者，并要求逐条引用作答', () => {
    const block = buildExternalQuestionListBlock([
      {
        messageId: 'm_0000000012',
        senderName: '郭龙',
        bodyPreview: '部署怎么配',
        createdAt: new Date('2026-12-21T00:00:00Z'),
      },
      {
        messageId: 'm_0000000013',
        senderName: '罗工',
        bodyPreview: '日志在哪看',
        createdAt: new Date('2026-12-21T00:01:00Z'),
      },
    ]);
    expect(block).toContain('1. [m_0000000012] 郭龙：部署怎么配');
    expect(block).toContain('2. [m_0000000013] 罗工：日志在哪看');
    expect(block).toContain('逐条作答');
    expect(block).toContain('vteam_wecom_reply');
    expect(block).toContain('replyToUser');
  });
});
