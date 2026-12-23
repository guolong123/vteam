import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IdGeneratorService } from '../common/id-generator';
import { EVENT_TYPES } from '../common/constants/event.constants';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import {
  WorkerClient,
  WorkerUnavailableException,
} from '../workers/worker.client';
import { ReplyQuestionDto } from './dto/reply-question.dto';
import {
  AGENT_QUESTION_KINDS,
  QUESTION_CONFIRM_INTEGRITY_ERRORS,
  QUESTIONS_ERRORS,
  SECRET_INPUT_BUDGET_MS,
  SECRET_QUESTION_SOURCE,
} from './questions.constants';
import { QuestionsService } from './questions.service';

describe('QuestionsService（AgentQuestion 读/回复：worker 转发 + 落库 + emit 收敛）', () => {
  let service: QuestionsService;
  let prisma: {
    agentQuestion: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    session: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
    };
    worker: { findUnique: jest.Mock };
    task: { findUnique: jest.Mock; findMany: jest.Mock };
    team: { findUnique: jest.Mock; findMany: jest.Mock };
    teamMember: { findFirst: jest.Mock };
  };
  let realtime: { emit: jest.Mock };
  let workerClient: { questionReply: jest.Mock; permissionReply: jest.Mock };
  let idGen: { nextId: jest.Mock; seed: jest.Mock };

  const aqRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'aq_0000000001',
    requestId: 'que_1',
    sessionId: 's_1',
    taskId: 't_1',
    agentId: 'a_1',
    kind: 'question',
    content: {
      questions: [{ question: '继续吗？', header: '确认', options: [] }],
    },
    status: 'pending',
    answers: null,
    createdAt: new Date(),
    updatedAt: new Date('2026-08-12T00:00:00Z'),
    ...overrides,
  });

  beforeEach(async () => {
    idGen = { nextId: jest.fn(async () => 'aq_0000000001'), seed: jest.fn() };
    prisma = {
      agentQuestion: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      },
      session: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      worker: { findUnique: jest.fn() },
      team: {
        findUnique: jest.fn().mockResolvedValue({ managedMode: false }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      teamMember: { findFirst: jest.fn() },
      task: {
        findUnique: jest.fn().mockResolvedValue({ id: 't_1', teamId: 'tm_1' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    realtime = { emit: jest.fn().mockResolvedValue({ id: 'ev_1' }) };
    workerClient = {
      questionReply: jest.fn().mockResolvedValue(undefined),
      permissionReply: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuestionsService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
        { provide: RealtimeService, useValue: realtime },
        { provide: WorkerClient, useValue: workerClient },
      ],
    }).compile();
    service = module.get<QuestionsService>(QuestionsService);
  });

  describe('findAll', () => {
    it('taskId + status 过滤 → 透传 DTO 列表（会话页补拉）', async () => {
      prisma.agentQuestion.findMany.mockResolvedValue([aqRow()]);
      const list = await service.findAll({ taskId: 't_1', status: 'pending' });
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith({
        where: { taskId: 't_1', status: 'pending' },
        orderBy: { createdAt: 'desc' },
      });
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        id: 'aq_0000000001',
        kind: 'question',
        status: 'pending',
      });
    });

    it('status 缺省 pending（会话页默认补拉待处理）', async () => {
      prisma.agentQuestion.findMany.mockResolvedValue([]);
      await service.findAll({ taskId: 't_1' });
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith({
        where: { taskId: 't_1', status: 'pending' },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('托管团队 + 请求方是**主 Agent 本人** → managedMode 必须为 false（否则前端不弹窗、后端不许自确认 = 永久挂死）', async () => {
      prisma.agentQuestion.findMany.mockResolvedValue([
        aqRow({ kind: 'permission', content: { type: 'external_directory' } }),
      ]);
      prisma.task.findMany.mockResolvedValue([{ id: 't_1', teamId: 'tm_1' }]);
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', teamId: 'tm_1', teamMemberId: 'tmm_main' },
      ]);
      prisma.team.findMany.mockResolvedValue([
        { id: 'tm_1', managedMode: true, mainAgentMemberId: 'tmm_main' },
      ]);

      const list = await service.findAll({ taskId: 't_1', status: 'pending' });

      expect(list).toHaveLength(1);
      expect(list[0].managedMode).toBe(false);
    });

    it('托管团队 + 请求方是普通成员 → managedMode 保持 true（托管仍由主 Agent 代确认）', async () => {
      prisma.agentQuestion.findMany.mockResolvedValue([
        aqRow({ kind: 'permission', content: { type: 'external_directory' } }),
      ]);
      prisma.task.findMany.mockResolvedValue([{ id: 't_1', teamId: 'tm_1' }]);
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', teamId: 'tm_1', teamMemberId: 'tmm_member' },
      ]);
      prisma.team.findMany.mockResolvedValue([
        { id: 'tm_1', managedMode: true, mainAgentMemberId: 'tmm_main' },
      ]);

      const list = await service.findAll({ taskId: 't_1', status: 'pending' });

      expect(list).toHaveLength(1);
      expect(list[0].managedMode).toBe(true);
    });

    it('pending 超 TTL → 惰性过期落库 expired + emit 收敛 + 重查过滤（僵尸弹窗不无限）', async () => {
      const stale = aqRow({
        id: 'aq_stale',
        requestId: 'per_stale',
        kind: 'permission',
        status: 'pending',
        createdAt: new Date(Date.now() - 31 * 60 * 1000),
      });
      prisma.agentQuestion.findMany
        .mockResolvedValueOnce([stale])
        .mockResolvedValueOnce([]);
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ id: 'aq_stale', status: 'expired' }),
      );

      const list = await service.findAll({ taskId: 't_1', status: 'pending' });

      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_stale' },
        data: expect.objectContaining({ status: 'expired' }),
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true }),
        { type: 'team', id: 'tm_1' },
      );
      expect(list).toEqual([]);
    });

    /**
     * 回归（线上 k8s worker-37）：30min 惰性过期曾只把 DB 行标 expired + 广播收敛，
     * **从不向 serve 释放 pending** ⇒ 弹窗关闭了但会话仍挂着（实测挂 2608s，只有用户
     * 打开 opencode 页面才松开）。超时必须真的松手，否则「超时会解开」是假象。
     */
    it('超期过期必须同时向 serve 释放 pending（permission → reject 带原因；不是假收敛）', async () => {
      const stale = aqRow({
        id: 'aq_stale2',
        requestId: 'per_stale2',
        sessionId: 's_1',
        kind: 'permission',
        status: 'pending',
        createdAt: new Date(Date.now() - 31 * 60 * 1000),
        content: {
          type: 'external_directory',
          title: 'external_directory',
          pattern: '/data/repos/*',
        },
      });
      prisma.agentQuestion.findMany
        .mockResolvedValueOnce([stale])
        .mockResolvedValueOnce([]);
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({
          id: 'aq_stale2',
          status: 'expired',
          kind: 'permission',
          requestId: 'per_stale2',
        }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_x',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: { baseUrl: 'http://w:4199' },
      });

      await service.findAll({ taskId: 't_1', status: 'pending' });

      // 关键：真的向 worker 发了 reject（让模型降级，而不是继续等）
      expect(workerClient.permissionReply).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'w_1' }),
        {
          sessionId: 'ses_x',
          permissionId: 'per_stale2',
          response: 'reject',
        },
      );
      // 行仍终态 expired，且收敛帧照常
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'aq_stale2' },
          data: expect.objectContaining({ status: 'expired' }),
        }),
      );
    });

    it('超期过期时 serve 释放失败（worker 不可达）→ 只告警，不阻断终态与收敛广播', async () => {
      const stale = aqRow({
        id: 'aq_stale3',
        requestId: 'per_stale3',
        kind: 'permission',
        status: 'pending',
        createdAt: new Date(Date.now() - 31 * 60 * 1000),
      });
      prisma.agentQuestion.findMany
        .mockResolvedValueOnce([stale])
        .mockResolvedValueOnce([]);
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({
          id: 'aq_stale3',
          status: 'expired',
          kind: 'permission',
          requestId: 'per_stale3',
        }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_x',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.permissionReply.mockRejectedValueOnce(
        new Error('worker down'),
      );

      const list = await service.findAll({ taskId: 't_1', status: 'pending' });

      expect(list).toEqual([]);
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true }),
        expect.anything(),
      );
    });

    it('pending 未超 TTL → 不过期不重查（原样返回）', async () => {
      const fresh = aqRow({ id: 'aq_fresh', createdAt: new Date() });
      prisma.agentQuestion.findMany.mockResolvedValue([fresh]);
      const list = await service.findAll({ taskId: 't_1', status: 'pending' });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
      expect(realtime.emit).not.toHaveBeenCalled();
      expect(list).toHaveLength(1);
    });

    it('teamId 过滤 → 任务归属 + 会话归属双路 OR（无 schema 变更）', async () => {
      prisma.task.findMany.mockResolvedValue([{ id: 't_1' }, { id: 't_2' }]);
      prisma.session.findMany.mockResolvedValue([{ id: 's_1' }]);
      prisma.agentQuestion.findMany.mockResolvedValue([aqRow()]);

      const list = await service.findAll({ teamId: 'tm_1' });

      expect(prisma.task.findMany).toHaveBeenCalledWith({
        where: { teamId: 'tm_1' },
        select: { id: true },
      });
      expect(prisma.session.findMany).toHaveBeenCalledWith({
        where: { teamId: 'tm_1' },
        select: { id: true },
      });
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith({
        where: {
          status: 'pending',
          OR: [
            { taskId: { in: ['t_1', 't_2'] } },
            { taskId: 'team:tm_1' },
            { sessionId: { in: ['s_1'] } },
          ],
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(list).toHaveLength(1);
    });
  });

  describe('reply（question）', () => {
    it('answers 数组 → workerClient.questionReply 转发 → 落库 resolved + answers → emit {resolved}', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: { execBaseUrl: 'http://worker:4198' },
      });
      const updated = aqRow({ status: 'resolved', answers: [['继续']] });
      prisma.agentQuestion.update.mockResolvedValue(updated);

      const result = await service.reply('aq_1', {
        answers: [['继续']],
      } as ReplyQuestionDto);

      expect(workerClient.questionReply).toHaveBeenCalledWith(
        { id: 'w_1', capabilities: { execBaseUrl: 'http://worker:4198' } },
        { sessionId: 'ses_abc', requestId: 'que_1', answers: [['继续']] },
      );
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_0000000001' },
        data: { status: 'resolved', answers: [['继续']] },
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true, taskId: 't_1' }),
        { type: 'team', id: 'tm_1' },
      );
      expect(result.status).toBe('resolved');
    });

    it('answers=null → reject 转发 → 落库 rejected（用户拒绝）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ status: 'rejected', answers: null }),
      );

      await service.reply('aq_1', { answers: null } as ReplyQuestionDto);

      expect(workerClient.questionReply).toHaveBeenCalledWith(
        { id: 'w_1', capabilities: {} },
        { sessionId: 'ses_abc', requestId: 'que_1', answers: null },
      );
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_0000000001' },
        data: { status: 'rejected', answers: null },
      });
    });
  });

  describe('reply（permission）', () => {
    it('response=once → workerClient.permissionReply 转发 → 落库 resolved + {response}', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({
          id: 'aq_2',
          requestId: 'per_1',
          kind: 'permission',
          content: { title: 'bash', pattern: '/data/*' },
        }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({
          id: 'aq_2',
          status: 'resolved',
          answers: { response: 'once' },
        }),
      );

      await service.reply('aq_2', { response: 'once' } as ReplyQuestionDto);

      expect(workerClient.permissionReply).toHaveBeenCalledWith(
        { id: 'w_1', capabilities: {} },
        { sessionId: 'ses_abc', permissionId: 'per_1', response: 'once' },
      );
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_2' },
        data: { status: 'resolved', answers: { response: 'once' } },
      });
    });

    it('permission 缺 response → 400 QUESTION_INVALID_REPLY', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ kind: 'permission' }),
      );
      await expect(
        service.reply('aq_1', {} as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_INVALID_REPLY },
      });
    });

    it('response=reject → 落库带**可读原因**（被拒的动作/资源），拒绝不静默', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({
          id: 'aq_3',
          requestId: 'per_2',
          kind: 'permission',
          content: {
            title: 'external_directory',
            pattern: '/tmp/*',
            type: 'external_directory',
          },
        }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ id: 'aq_3', status: 'resolved' }),
      );

      await service.reply('aq_3', { response: 'reject' } as ReplyQuestionDto);

      expect(workerClient.permissionReply).toHaveBeenCalledWith(
        { id: 'w_1', capabilities: {} },
        { sessionId: 'ses_abc', permissionId: 'per_2', response: 'reject' },
      );
      const updateArg = prisma.agentQuestion.update.mock.calls[0][0] as {
        data: { answers: { response: string; reason?: string } };
      };
      expect(updateArg.data.answers.response).toBe('reject');
      expect(typeof updateArg.data.answers.reason).toBe('string');
      expect(updateArg.data.answers.reason).toContain('external_directory');
      expect(updateArg.data.answers.reason).toContain('/tmp/*');
      expect(updateArg.data.answers.reason).toContain('被拒绝');
    });
  });

  describe('reply 错误路径', () => {
    it('AgentQuestion 不存在 → 404 QUESTION_NOT_FOUND', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(null);
      await expect(
        service.reply('aq_missing', { answers: [['x']] } as ReplyQuestionDto),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('Todo9 failing-first：任务有团队归属但团队行缺失 → 404 QUESTION_TEAM_NOT_FOUND（托管读团队行）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ status: 'resolved', answers: [['继续']] }),
      );
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue(null);
      await expect(
        service.reply('aq_1', { answers: [['继续']] } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: 'QUESTION_TEAM_NOT_FOUND' },
      });
    });

    it('已终态（resolved）→ 400 QUESTION_ALREADY_RESOLVED（防重复回复）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ status: 'resolved' }),
      );
      await expect(
        service.reply('aq_1', { answers: [['x']] } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_ALREADY_RESOLVED },
      });
    });

    it('question 缺 answers → 400 QUESTION_INVALID_REPLY', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      await expect(
        service.reply('aq_1', {} as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_INVALID_REPLY },
      });
    });

    it('ses_ 前缀 sessionId（ingress 反查失败兜底）→ 直接透传 worker，worker 按团队会话（teamId + 团队成员）反查', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({
          id: 'aq_3',
          requestId: 'que_3',
          sessionId: 'ses_abc',
          taskId: 't_9',
          agentId: 'a_9',
        }),
      );
      prisma.session.findUnique.mockResolvedValue(null); // ses_ 无主键记录
      prisma.task.findUnique.mockResolvedValue({
        id: 't_9',
        teamId: 'tm_9',
        managedMode: false,
      });
      prisma.teamMember.findFirst.mockResolvedValue({
        id: 'tmm_9',
        agentId: 'a_9',
      });
      prisma.session.findFirst.mockResolvedValue({ workerId: 'w_1' });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ id: 'aq_3', status: 'resolved' }),
      );

      await service.reply('aq_3', { answers: [['继续']] } as ReplyQuestionDto);

      expect(prisma.teamMember.findFirst).toHaveBeenCalledWith({
        where: { teamId: 'tm_9', agentId: 'a_9' },
        select: { id: true },
      });
      expect(prisma.session.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_9',
          teamMemberId: 'tmm_9',
          workerId: { not: null },
        },
        select: { workerId: true },
        orderBy: { updatedAt: 'desc' },
      });
      expect(workerClient.questionReply).toHaveBeenCalledWith(
        { id: 'w_1', capabilities: {} },
        { sessionId: 'ses_abc', requestId: 'que_3', answers: [['继续']] },
      );
    });

    it('session 无 instanceRef → 503 QUESTION_WORKER_UNAVAILABLE（不静默）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: null,
      });
      await expect(
        service.reply('aq_1', { answers: [['x']] } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_WORKER_UNAVAILABLE },
      });
    });

    it('session 无绑定 worker → 503 QUESTION_WORKER_UNAVAILABLE', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: null,
        instanceRef: 'ses_abc',
      });
      await expect(
        service.reply('aq_1', { answers: [['x']] } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_WORKER_UNAVAILABLE },
      });
    });

    it('workerClient 失败（worker 不可达）→ 向上抛 503 WorkerUnavailableException（不静默）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(aqRow());
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.questionReply.mockRejectedValue(
        new ServiceUnavailableException('worker offline'),
      );

      await expect(
        service.reply('aq_1', { answers: [['x']] } as ReplyQuestionDto),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    /**
     * 多选答案加边界（2026-11-13 用户反馈「回传是纯文本、数逗号才知道选了几个」）：
     * 内核用 ", " join answers，选项 label 自带逗号时模型无法区分边界；
     * 平台在多选（>1 项）时给每个 label 包「」。
     */
    it('多选答案 → 传给内核的 label 加「」边界；单选保持原样', async () => {
      prisma.agentQuestion.findUnique
        .mockResolvedValueOnce(
          aqRow({ id: 'aq_m1', requestId: 'frm_m1', kind: 'question' }),
        )
        .mockResolvedValueOnce(
          aqRow({ id: 'aq_m2', requestId: 'frm_m2', kind: 'question' }),
        );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      prisma.agentQuestion.update.mockImplementation(async (args: any) =>
        aqRow({ id: args.where.id, status: 'resolved' }),
      );

      // 多选 3 项
      await service.reply('aq_m1', {
        answers: [['选项 A, 含逗号', '乙', '丙']],
      } as ReplyQuestionDto);
      expect(
        workerClient.questionReply.mock.calls.at(-1)?.[1]?.answers,
      ).toEqual([['「选项 A, 含逗号」', '「乙」', '「丙」']]);

      // 单选 1 项 → 不包裹
      await service.reply('aq_m2', {
        answers: [['选项 A']],
      } as ReplyQuestionDto);
      expect(
        workerClient.questionReply.mock.calls.at(-1)?.[1]?.answers,
      ).toEqual([['选项 A']]);
    });

    /**
     * 2026-11-13 用户反馈：弹窗「刷新页面、点按钮都清不了」。
     * worker exec-server 对已不存在的 pending question 回的是 **HTTP 400**
     * （不是 404），旧实现只认 404 ⇒ 永远不走终态化 ⇒ 前端拿到 503、弹窗卡死。
     */
    it('僵尸 pending（转发 serve 400）同样终态化，不再 503 卡死', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ id: 'aq_400', requestId: 'frm_stale', kind: 'question' }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.questionReply.mockRejectedValue(
        new WorkerUnavailableException('w_1', 'question reply HTTP 400'),
      );
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({
          id: 'aq_400',
          status: 'expired',
          answers: {
            expired: true,
            reason: 'reply 转发 serve 400（frm_stale）',
          },
        }),
      );

      await expect(
        service.reply('aq_400', { answers: [['A']] } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_EXPIRED },
      });
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_400' },
        data: expect.objectContaining({ status: 'expired' }),
      });
    });

    it('worker 5xx → 仍抛 503（可重试，不误判为僵尸）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ id: 'aq_500', requestId: 'frm_500', kind: 'question' }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.questionReply.mockRejectedValue(
        new WorkerUnavailableException('w_1', 'question reply HTTP 500'),
      );

      await expect(
        service.reply('aq_500', { answers: [['A']] } as ReplyQuestionDto),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('僵尸 pending（转发 serve 404）→ 终态落库 expired + emit 收敛 + 抛 410 QUESTION_EXPIRED', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ id: 'aq_4', requestId: 'per_stale', kind: 'permission' }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.permissionReply.mockRejectedValue(
        new WorkerUnavailableException('w_1', 'permission reply HTTP 404'),
      );
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({
          id: 'aq_4',
          status: 'expired',
          answers: {
            expired: true,
            reason: 'reply 转发 serve 404（per_stale）',
          },
        }),
      );

      await expect(
        service.reply('aq_4', { response: 'once' } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_EXPIRED },
      });
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_4' },
        data: expect.objectContaining({ status: 'expired' }),
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true, taskId: 't_1' }),
        { type: 'team', id: 'tm_1' },
      );
    });

    it('404 + probe 仍 pending（罕见竞态）→ 沿旧逻辑按 expired 收敛', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({ id: 'aq_race', requestId: 'per_race', kind: 'permission' }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.permissionReply.mockRejectedValue(
        new WorkerUnavailableException(
          'w_1',
          'permission reply HTTP 404',
          404,
          undefined,
          {
            code: 'QUESTION_EXPIRED',
            probe: { sessionAlive: true, stillPending: true },
          },
        ),
      );
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ id: 'aq_race', status: 'expired' }),
      );

      await expect(
        service.reply('aq_race', { response: 'once' } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_EXPIRED },
      });
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_race' },
        data: expect.objectContaining({ status: 'expired' }),
      });
    });

    it('404 + probe 会话活且请求已不在 pending → resolved 收敛 + 410 QUESTION_ALREADY_HANDLED（fb_0000000001）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(
        aqRow({
          id: 'aq_handled',
          requestId: 'per_handled',
          kind: 'permission',
        }),
      );
      prisma.session.findUnique.mockResolvedValue({
        workerId: 'w_1',
        instanceRef: 'ses_abc',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        capabilities: {},
      });
      workerClient.permissionReply.mockRejectedValue(
        new WorkerUnavailableException(
          'w_1',
          'permission reply HTTP 404',
          404,
          undefined,
          {
            code: 'QUESTION_EXPIRED',
            probe: { sessionAlive: true, stillPending: false },
          },
        ),
      );
      prisma.agentQuestion.update.mockResolvedValue(
        aqRow({ id: 'aq_handled', status: 'resolved' }),
      );

      await expect(
        service.reply('aq_handled', {
          response: 'once',
        } as ReplyQuestionDto),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_ALREADY_HANDLED },
      });
      // resolved（非 expired）收敛 + autoHandled 留痕 + intendedResponse 审计
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_handled' },
        data: expect.objectContaining({
          status: 'resolved',
          answers: expect.objectContaining({
            autoHandled: true,
            intendedResponse: 'once',
          }),
        }),
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true, taskId: 't_1' }),
        { type: 'team', id: 'tm_1' },
      );
    });
  });

  describe('onModuleInit（重启续号）', () => {
    it('对齐 aq_ 前缀序号（resyncIdPrefix 幂等调用）', async () => {
      await service.onModuleInit();
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith({
        where: { id: { startsWith: 'aq_' } },
        select: { id: true },
      });
    });

    it('重启后 que 计数器从 request_id 最大数字尾段续号（...07 → ...08，不重发 ...01 撞 P2002）', async () => {
      // 模拟进程重启：全新的 IdGeneratorService（内存计数器全空 = 重启归零）。
      const restartedModule = await Test.createTestingModule({
        providers: [
          QuestionsService,
          { provide: PrismaService, useValue: prisma },
          { provide: IdGeneratorService, useValue: new IdGeneratorService() },
          { provide: RealtimeService, useValue: realtime },
          { provide: WorkerClient, useValue: workerClient },
        ],
      }).compile();
      const restarted = restartedModule.get<QuestionsService>(QuestionsService);

      prisma.agentQuestion.findMany.mockImplementation(
        (args: {
          where?: {
            id?: { startsWith?: string };
            requestId?: { startsWith?: string };
          };
          select?: Record<string, boolean>;
        }) => {
          if (args?.where?.requestId?.startsWith === 'que_platform_') {
            return Promise.resolve([
              { requestId: 'que_platform_0000000007' },
              { requestId: 'que_platform_not-a-seq' }, // 非数字尾段必须忽略
              { requestId: 'que_platform_' }, // 空尾段必须忽略
              { requestId: `que_platform_${'9'.repeat(25)}` }, // 超安全整数尾段必须忽略
              { requestId: 'per_0000000099' }, // 非 que_platform_ 行不参与
            ]);
          }
          return Promise.resolve([]); // aq_ 续号：重启后空表
        },
      );
      prisma.team.findUnique.mockResolvedValue({
        managedMode: false,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.agentQuestion.create.mockImplementation(
        ({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve(aqRow({ ...data })),
      );

      await restarted.onModuleInit();

      // 必须真的按 request_id 前缀查询（防“没查也算绿”的假成功）
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith({
        where: { requestId: { startsWith: 'que_platform_' } },
        select: { requestId: true },
      });

      const input = {
        template: 'echo $TOKEN',
        variables: [{ name: 'TOKEN', secret: true }],
      };
      const first = await restarted.createSecretForPlatform('t_1', input, {
        agentId: 'a_1',
      });
      const firstInsert =
        prisma.agentQuestion.create.mock.calls[
          prisma.agentQuestion.create.mock.calls.length - 1
        ][0];
      // 断言实际生成并落库的 requestId（而非仅 seed 被调用）
      expect(firstInsert.data.requestId).toBe('que_platform_0000000008');
      expect(first.requestId).toBe('que_platform_0000000008');
      expect(first.requestId).not.toBe('que_platform_0000000001');

      const second = await restarted.createSecretForPlatform('t_1', input, {
        agentId: 'a_1',
      });
      expect(second.requestId).toBe('que_platform_0000000009');
      expect(
        prisma.agentQuestion.create.mock.calls[
          prisma.agentQuestion.create.mock.calls.length - 1
        ][0].data.requestId,
      ).toBe('que_platform_0000000009');
    });
  });

  /** 平台 question 行（content.source='platform'，确认门场景）。 */
  const platformRow = (overrides: Record<string, unknown> = {}) =>
    aqRow({
      id: 'aq_platform',
      requestId: 'que_platform_0000000001',
      sessionId: 's_main',
      content: {
        questions: [
          {
            question: '申请将 开发者 加入团队，是否确认？',
            header: '团队增员确认',
            options: [
              { label: '确认', description: '' },
              { label: '拒绝', description: '' },
            ],
          },
        ],
        source: 'platform',
      },
      ...overrides,
    });

  describe('createForPlatform（平台侧创建确认门 question，L2 自治，会话占位走团队主成员会话）', () => {
    it('创建落库：que_platform_ requestId + 主成员团队会话占位 + content 前端形状(source=platform) + emit AGENT_QUESTION', async () => {
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
        managedMode: false,
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.agentQuestion.create.mockResolvedValue(platformRow());

      const result = await service.createForPlatform(
        't_1',
        {
          question: '申请将 开发者 加入团队，是否确认？',
          header: '团队增员确认',
          options: ['确认', '拒绝'],
        },
        { agentId: 'a_1', requesterInstanceId: 'tmm_sender' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: {
          id: 'aq_0000000001',
          requestId: 'que_platform_0000000001',
          sessionId: 's_main',
          taskId: 't_1',
          agentId: 'a_1',
          kind: 'question',
          content: {
            questions: [
              {
                question: '申请将 开发者 加入团队，是否确认？',
                header: '团队增员确认',
                options: [
                  { label: '确认', description: '' },
                  { label: '拒绝', description: '' },
                ],
              },
            ],
            source: 'platform',
            requesterInstanceId: 'tmm_sender',
          },
          status: 'pending',
        },
      });
      // Todo 12:团队域投递 — create emit 须带顶层 teamId（与 scope 同源），
      // 否则 web matchesScope team: 兜底按真实 t_... taskId 匹配失败、实时帧被丢弃。
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({
          taskId: 't_1',
          teamId: 'tm_1',
          question: expect.objectContaining({
            requestId: 'que_platform_0000000001',
          }),
        }),
        { type: 'team', id: 'tm_1' },
      );
      expect(result.requestId).toBe('que_platform_0000000001');
    });

    it('无主成员团队会话 → sessionId 占位符（s_placeholder，仅满足非空约束不实际转发）', async () => {
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
        managedMode: false,
      });
      prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
      prisma.agentQuestion.create.mockResolvedValue(
        platformRow({ sessionId: 's_placeholder' }),
      );

      await service.createForPlatform('t_1', {
        question: 'Q',
        options: ['确认', '拒绝'],
      });

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ sessionId: 's_placeholder' }),
      });
      expect(prisma.session.findFirst).not.toHaveBeenCalled();
    });

    it('团队维度（options.teamId）：taskId 落 team:<teamId> + sessionId 取团队主成员会话 + emit 团队作用域', async () => {
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_9',
        mainAgentMemberId: 'tmm_main',
        managedMode: false,
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_team_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_9' });
      prisma.agentQuestion.create.mockResolvedValue(
        platformRow({ taskId: 'team:tm_9', sessionId: 's_team_main' }),
      );

      const result = await service.createForPlatform(
        '',
        {
          question: '申请将 开发者 加入团队，是否确认？',
          header: '团队增员确认',
          options: ['确认', '拒绝'],
        },
        { agentId: 'a_1', teamId: 'tm_9', requesterInstanceId: 'tmm_main' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          taskId: 'team:tm_9',
          sessionId: 's_team_main',
        }),
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ taskId: 'team:tm_9', teamId: 'tm_9' }),
        { type: 'team', id: 'tm_9' },
      );
      expect(result.taskId).toBe('team:tm_9');
    });
  });

  describe('平台 question 短路（Oracle R2 旁路：不转发 worker）', () => {
    it('reply 平台 question → workerClient 不调用 → 终态落库 + hook 收到二维 answers + emit resolved 收敛', async () => {
      const hook = jest.fn().mockResolvedValue(undefined);
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(platformRow());
      await service.createForPlatform(
        't_1',
        { question: 'Q', options: ['确认', '拒绝'] },
        { onResolved: hook },
      );

      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'resolved', answers: [['确认']] }),
      );

      const result = await service.reply(
        'aq_platform',
        { answers: [['确认']] } as ReplyQuestionDto,
        'u_1',
      );

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(prisma.session.findUnique).toHaveBeenCalledWith({
        where: { id: 's_main' },
        select: { teamId: true },
      });
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_platform' },
        data: { status: 'resolved', answers: [['确认']] },
      });
      expect(hook).toHaveBeenCalledWith({
        answers: [['确认']],
        actor: { type: 'user', id: 'u_1' },
      });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true, taskId: 't_1' }),
        { type: 'team', id: 'tm_1' },
      );
      expect(result.status).toBe('resolved');
    });

    it('confirmByAgent 平台 question → 旁路 + hook actor={type:agent, id:主成员}', async () => {
      const hook = jest.fn().mockResolvedValue(undefined);
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
        managedMode: true,
      });
      prisma.agentQuestion.create.mockResolvedValue(platformRow());
      await service.createForPlatform(
        't_1',
        { question: 'Q', options: ['确认', '拒绝'] },
        { onResolved: hook },
      );

      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'resolved', answers: [['确认']] }),
      );

      const result = await service.confirmByAgent({
        taskId: 't_1',
        instanceId: 'tmm_main',
        requestId: 'que_platform_0000000001',
        kind: 'question',
        answers: [['确认']],
      });

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(hook).toHaveBeenCalledWith({
        answers: [['确认']],
        actor: { type: 'agent', id: 'tmm_main' },
      });
      expect(result.status).toBe('resolved');
    });

    it('confirmByAgent 非主成员不再被身份门拒绝 → 正常终态落库（原团队主门 403 已移除）', async () => {
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
        managedMode: true,
      });
      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.session.findUnique.mockResolvedValue({
        teamMemberId: 'tmm_sender',
      });
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'resolved', answers: [['确认']] }),
      );

      const result = await service.confirmByAgent({
        taskId: 't_1',
        instanceId: 'tmm_other',
        requestId: 'que_platform_0000000001',
        kind: 'question',
        answers: [['确认']],
      });

      expect(result.status).toBe('resolved');
    });

    it('confirmByAgent 自批（发起者会话成员 == 确认者）→ 403 SELF_CONFIRMATION_FORBIDDEN', async () => {
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.session.findUnique.mockResolvedValue({
        teamMemberId: 'tmm_other',
      });

      const err = await service
        .confirmByAgent({
          taskId: 't_1',
          instanceId: 'tmm_other',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('confirmByAgent 跨任务确认（请求归属他任务）→ 403 CROSS_TASK_FORBIDDEN', async () => {
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.agentQuestion.findUnique.mockResolvedValue(
        platformRow({ taskId: 't_other' }),
      );

      const err = await service
        .confirmByAgent({
          taskId: 't_1',
          instanceId: 'tmm_main',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.CROSS_TASK_FORBIDDEN,
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('confirmByAgent team:<id> 形态（团队会话行 taskId 空）→ 会话团队归属校验通过 + 收敛帧补 team 形态', async () => {
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_9',
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_9' });
      prisma.agentQuestion.findUnique.mockResolvedValue(
        platformRow({ taskId: '', sessionId: 's_9' }),
      );
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ taskId: '', sessionId: 's_9', status: 'resolved' }),
      );

      const result = await service.confirmByAgent({
        taskId: 'team:tm_9',
        instanceId: 'tmm_main',
        requestId: 'que_platform_0000000001',
        kind: 'question',
        answers: [['确认']],
      });

      expect(result.status).toBe('resolved');
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true, taskId: 'team:tm_9' }),
        { type: 'team', id: 'tm_9' },
      );
    });

    it('confirmByAgent 团队维度任务形态自批（请求 team:<teamId> + 发起者 == 确认者）→ 403 SELF_CONFIRMATION_FORBIDDEN', async () => {
      prisma.team.findUnique.mockResolvedValue({ id: 'tm_9' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_9' });
      prisma.agentQuestion.findUnique.mockResolvedValue(
        platformRow({
          taskId: 'team:tm_9',
          sessionId: 's_team',
          content: {
            questions: [],
            source: 'platform',
            requesterInstanceId: 'tmm_main',
          },
        }),
      );

      const err = await service
        .confirmByAgent({
          taskId: 'team:tm_9',
          instanceId: 'tmm_main',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('confirmByAgent team:<id> 形态但行会话归属他团队 → 403 CROSS_TASK_FORBIDDEN', async () => {
      prisma.team.findUnique.mockResolvedValue({ id: 'tm_9' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_other' });
      prisma.agentQuestion.findUnique.mockResolvedValue(
        platformRow({ taskId: '', sessionId: 's_9' }),
      );

      const err = await service
        .confirmByAgent({
          taskId: 'team:tm_9',
          instanceId: 'tmm_main',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.CROSS_TASK_FORBIDDEN,
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('拒绝（answers=null）→ 终态落库 rejected + hook 收到 answers=null（拒绝不执行）', async () => {
      const hook = jest.fn().mockResolvedValue(undefined);
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.agentQuestion.create.mockResolvedValue(platformRow());
      await service.createForPlatform(
        't_1',
        { question: 'Q', options: ['确认', '拒绝'] },
        { onResolved: hook },
      );

      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'rejected', answers: null }),
      );

      await service.reply(
        'aq_platform',
        { answers: null } as ReplyQuestionDto,
        'u_1',
      );

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_platform' },
        data: { status: 'rejected', answers: null },
      });
      expect(hook).toHaveBeenCalledWith({
        answers: null,
        actor: { type: 'user', id: 'u_1' },
      });
    });

    it('hook 抛错（如终态回调）→ 不阻塞弹窗收敛（question 已终态落库）', async () => {
      const hook = jest.fn().mockRejectedValue(new Error('updateTeam 409'));
      prisma.task.findUnique.mockResolvedValue({
        id: 't_1',
        teamId: 'tm_1',
      });
      prisma.agentQuestion.create.mockResolvedValue(platformRow());
      await service.createForPlatform(
        't_1',
        { question: 'Q', options: ['确认', '拒绝'] },
        { onResolved: hook },
      );

      prisma.agentQuestion.findUnique.mockResolvedValue(platformRow());
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'resolved', answers: [['确认']] }),
      );

      const result = await service.reply(
        'aq_platform',
        { answers: [['确认']] } as ReplyQuestionDto,
        'u_1',
      );

      expect(result.status).toBe('resolved');
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ resolved: true }),
        { type: 'team', id: 'tm_1' },
      );
    });
  });

  describe('平台 question 自批拒绝端到端（发起者记录 → 确认者比对，真实路径）', () => {
    /**
     * 走真实 createForPlatform 组装 content（requesterInstanceId 落库）→ 捕获落库行供
     * 后续按 requestId 读回 → 真实 confirmByAgent 校验。刻意**不** mock session.findUnique
     * 返回确认者自身 id（旧套件正因如此而盲）：平台行必须靠记录的发起者拒绝自批，
     * 不能依赖主成员会话占位。
     */
    const createThenReadBack = async (requesterInstanceId: string) => {
      let created: Record<string, unknown> | null = null;
      prisma.agentQuestion.create.mockImplementation(
        async ({ data }: { data: Record<string, unknown> }) => {
          created = { ...platformRow(), ...data };
          return created;
        },
      );
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
        managedMode: true,
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });

      await service.createForPlatform(
        't_1',
        { question: 'Q', options: ['确认', '拒绝'] },
        { agentId: 'a_1', requesterInstanceId },
      );
      expect(
        (created as unknown as { content: { requesterInstanceId: string } })
          .content.requesterInstanceId,
      ).toBe(requesterInstanceId);
      prisma.agentQuestion.findUnique.mockImplementation(async () => created);
    };

    it('createForPlatform(requester=m_A) → confirmByAgent(m_A) 拒绝 SELF_CONFIRMATION_FORBIDDEN', async () => {
      await createThenReadBack('m_A');

      const err = await service
        .confirmByAgent({
          taskId: 't_1',
          instanceId: 'm_A',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
      });
      // 自批在终态落库前被拒：请求仍 pending，未执行增员钩子。
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });

    it('同一请求由不同成员 m_B 确认 → 成功终态（能力未被移除）', async () => {
      await createThenReadBack('m_A');
      prisma.agentQuestion.update.mockResolvedValue(
        platformRow({ status: 'resolved', answers: [['确认']] }),
      );

      const result = await service.confirmByAgent({
        taskId: 't_1',
        instanceId: 'm_B',
        requestId: 'que_platform_0000000001',
        kind: 'question',
        answers: [['确认']],
      });

      expect(result.status).toBe('resolved');
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_0000000001' },
        data: { status: 'resolved', answers: [['确认']] },
      });
    });

    it('跨任务确认（请求归属他任务）→ 仍拒绝 CROSS_TASK_FORBIDDEN', async () => {
      await createThenReadBack('m_A');

      const err = await service
        .confirmByAgent({
          taskId: 't_other',
          instanceId: 'm_A',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['确认']],
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.CROSS_TASK_FORBIDDEN,
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
    });
  });

  describe('secret_input（不回显的敏感输入生命周期）', () => {
    /** no-leak 哨兵：断言 update 参数 / SSE 序列化 payload / DTO 均 0 命中。 */
    const SECRET_SENTINEL = 's3cr3t-A9f';

    /** todo 9 证据 sink：仅在 VTEAM_TASK9_SINK_DIR 设置时落盘，未设置零副作用。 */
    const SINK_DIR = process.env.VTEAM_TASK9_SINK_DIR;
    const dumpSink = (file: string, text: string): void => {
      if (!SINK_DIR) return;
      fs.mkdirSync(SINK_DIR, { recursive: true });
      fs.appendFileSync(path.join(SINK_DIR, file), `${text}\n`);
    };

    /** secret_input pending 行（content 只有模板 + 变量元数据，无值）。 */
    const secretRow = (overrides: Record<string, unknown> = {}) =>
      aqRow({
        id: 'aq_secret',
        requestId: 'que_platform_0000000001',
        kind: AGENT_QUESTION_KINDS.SECRET_INPUT,
        content: {
          source: SECRET_QUESTION_SOURCE,
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
          reason: '导出订单表',
        },
        ...overrides,
      });

    /** 落库回显真实入参：update 直接回写收到的 status/answers（断言的 payload 来自真实调用参数）。 */
    const echoUpdate = () => {
      prisma.agentQuestion.update.mockImplementation(
        async (args: { data: { status: string; answers: unknown } }) => ({
          ...secretRow(),
          status: args.data.status,
          answers: args.data.answers,
        }),
      );
    };

    /** 走真实 createSecretForPlatform 注册终态钩子（key=requestId），返回 mock hook。 */
    const createSecretQuestion = async () => {
      const hook = jest.fn().mockResolvedValue(undefined);
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
        managedMode: false,
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());
      await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
          reason: '导出订单表',
        },
        { agentId: 'a_1', onSecretResolved: hook },
      );
      prisma.agentQuestion.create.mockClear();
      return hook;
    };

    it('输入预算常量固定 540s（阻塞式 secret_command 的输入预算，不是 600s）', () => {
      expect(SECRET_INPUT_BUDGET_MS).toBe(540 * 1000);
      expect(AGENT_QUESTION_KINDS.SECRET_INPUT).toBe('secret_input');
      expect(SECRET_QUESTION_SOURCE).toBe('secret_input');
    });

    it('createSecretForPlatform：content 只落模板与变量元数据（source=secret_input）+ 返回 managedMode:false + emit 收敛帧', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
        managedMode: false,
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());

      const result = await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
          reason: '导出订单表',
        },
        { agentId: 'a_1' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: {
          id: 'aq_0000000001',
          requestId: 'que_platform_0000000001',
          sessionId: 's_main',
          taskId: 't_1',
          agentId: 'a_1',
          kind: AGENT_QUESTION_KINDS.SECRET_INPUT,
          content: {
            source: SECRET_QUESTION_SOURCE,
            template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
            variables: [{ name: 'DB_PASSWORD', secret: true }],
            reason: '导出订单表',
            // T4(B2)：与 createForPlatform 同形。未传 requesterInstanceId 时为 null。
            requesterInstanceId: null,
          },
          status: 'pending',
        },
      });
      expect(result).toMatchObject({
        kind: AGENT_QUESTION_KINDS.SECRET_INPUT,
        status: 'pending',
        managedMode: false,
      });
      // Todo 12:团队域投递 — secret create emit 同样须带顶层 teamId（弹窗不刷新即弹）。
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({
          taskId: 't_1',
          teamId: 'tm_1',
          question: expect.objectContaining({
            kind: AGENT_QUESTION_KINDS.SECRET_INPUT,
          }),
        }),
        { type: 'team', id: 'tm_1' },
      );
    });

    it('与托管模式解耦：托管团队 + 非主 Agent 发起**照常建行**（用户决策 2026-09-29）', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        managedMode: true,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue({
        id: 'q_1',
        taskId: 't_1',
        agentId: 'a_1',
        kind: 'secret_input',
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const dto = await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1', requesterInstanceId: 'tmm_other' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledTimes(1);
      expect(dto.kind).toBe('secret_input');
    });

    it('secret_input 的 DTO 恒 managedMode=false ⇒ 托管与非托管下都弹窗（用户要求 2 的看护）', async () => {
      for (const managedMode of [true, false]) {
        prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
        prisma.team.findUnique.mockResolvedValue({
          managedMode,
          mainAgentMemberId: 'tmm_main',
        });
        prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
        prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
        prisma.agentQuestion.create.mockResolvedValue({
          id: 'q_1',
          taskId: 't_1',
          agentId: 'a_1',
          kind: 'secret_input',
          status: 'pending',
          createdAt: new Date(),
          updatedAt: new Date(),
        } as any);

        const dto = await service.createSecretForPlatform(
          't_1',
          {
            template: 'echo {{TOKEN}}',
            variables: [{ name: 'TOKEN', secret: true }],
          },
          { agentId: 'a_1', requesterInstanceId: 'tmm_other' },
        );

        expect(dto.managedMode).toBe(false);
      }
    });

    it('团队直聊且主 Agent 会话缺失 → 快速失败，不落占位行（否则调用方空等 540s）', async () => {
      prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
      prisma.session.findFirst.mockResolvedValue(null);
      prisma.session.findUnique.mockResolvedValue(null);

      const err = await service
        .createSecretForPlatform(
          '',
          {
            template: 'echo {{TOKEN}}',
            variables: [{ name: 'TOKEN', secret: true }],
          },
          { teamId: 'tm_1' },
        )
        .then(
          () => undefined,
          (e: unknown) => e as { getResponse(): { code?: string } },
        );

      expect(err?.getResponse().code).toBe(
        QUESTIONS_ERRORS.QUESTION_WORKER_UNAVAILABLE,
      );
      expect(prisma.agentQuestion.create).not.toHaveBeenCalled();
    });

    // ------------------------------------------------------------------
    // is_0000000001 问题 2：托管模式放行主 Agent，密钥值仍由用户提供
    // ------------------------------------------------------------------

    it('与托管模式解耦：托管团队下 secret_input 照常创建，DTO 与 emit 的 managedMode 恒 false', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        managedMode: true,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());

      const result = await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1', requesterInstanceId: 'tmm_main' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledTimes(1);
      // 关键：团队明明托管中，DTO 仍必须 managedMode=false —— 前端据此过滤
      // (!q.managedMode)，带 true 会让密钥弹窗永不出现，等于把主 Agent 也堵死。
      expect(result.managedMode).toBe(false);
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({
          question: expect.objectContaining({ managedMode: false }),
        }),
        { type: 'team', id: 'tm_1' },
      );
    });

    it('toDto 口径：secret_input 恒 managedMode=false（reply/expire 收敛帧同样带 false）', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      echoUpdate();

      const result = await service.reply(
        'aq_secret',
        { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
        'u_1',
      );

      expect(result.managedMode).toBe(false);
      const emitted = realtime.emit.mock.calls.find(
        (call) => call[0] === EVENT_TYPES.AGENT_QUESTION,
      );
      expect(emitted?.[1]).toMatchObject({
        question: expect.objectContaining({ managedMode: false }),
      });
      await hook;
    });

    it('团队直聊（taskId="" + teamId）→ 落库走团队主 Agent 会话，不查任务表', async () => {
      prisma.task.findUnique.mockReset();
      prisma.team.findUnique.mockResolvedValue({
        managedMode: false,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(
        secretRow({ taskId: '', sessionId: 's_main' }),
      );

      const result = await service.createSecretForPlatform(
        '',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1', teamId: 'tm_1', requesterInstanceId: 'tmm_main' },
      );

      expect(prisma.task.findUnique).not.toHaveBeenCalled();
      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ taskId: '', sessionId: 's_main' }),
      });
      expect(result).toMatchObject({ taskId: '', managedMode: false });
      expect(realtime.emit).toHaveBeenCalledWith(
        EVENT_TYPES.AGENT_QUESTION,
        expect.objectContaining({ teamId: 'tm_1' }),
        { type: 'team', id: 'tm_1' },
      );
    });

    // ------------------------------------------------------------------
    // T4（B2）：content 必须落 requesterInstanceId，否则自确认校验 1a 永不触发
    // ------------------------------------------------------------------

    it('T4 验收①：落库行 content.requesterInstanceId 等于传入值（与 createForPlatform 同形）', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        managedMode: false,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());

      await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1', requesterInstanceId: 'tmm_caller' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          content: expect.objectContaining({
            requesterInstanceId: 'tmm_caller',
          }),
        }),
      });
    });

    it('T4 验收①b：未传 requesterInstanceId 时落 null（向后兼容，存量行同形）', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        managedMode: false,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());

      await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1' },
      );

      expect(prisma.agentQuestion.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          content: expect.objectContaining({ requesterInstanceId: null }),
        }),
      });
    });

    it('T4 验收②回归：落库后 confirmByAgent 三道防线行为不变（secret_input 仍 100% 被拒）', async () => {
      prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
      prisma.team.findUnique.mockResolvedValue({
        managedMode: false,
        mainAgentMemberId: 'tmm_main',
      });
      prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
      prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
      prisma.agentQuestion.create.mockResolvedValue(secretRow());
      await service.createSecretForPlatform(
        't_1',
        {
          template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
          variables: [{ name: 'DB_PASSWORD', secret: true }],
        },
        { agentId: 'a_1', requesterInstanceId: 'tmm_caller' },
      );

      // 防线 2（row.kind 等值）：kind 声明 secret_input 时 confirmByAgent 必拒。
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      await expect(
        service.confirmByAgent({
          taskId: 't_1',
          instanceId: 'tmm_other',
          requestId: 'que_platform_0000000001',
          kind: 'secret_input',
          answers: [['任意']],
        } as unknown as Parameters<typeof service.confirmByAgent>[0]),
      ).rejects.toBeDefined();

      // 防线 1a（自确认）：**读回落库行的 content.requesterInstanceId**——这正是 T4
      // 的要害：字段不落库时 1a 永不触发（此处若用不带该字段的 secretRow()，本断言
      // 会退化成 INVALID_REPLY，正好演示缺字段的后果）。
      prisma.agentQuestion.findUnique.mockResolvedValue(
        secretRow({
          content: {
            source: SECRET_QUESTION_SOURCE,
            template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
            variables: [{ name: 'DB_PASSWORD', secret: true }],
            reason: '导出订单表',
            requesterInstanceId: 'tmm_caller',
          },
        }),
      );
      await expect(
        service.confirmByAgent({
          taskId: 't_1',
          instanceId: 'tmm_caller',
          requestId: 'que_platform_0000000001',
          kind: 'question',
          answers: [['任意']],
        }),
      ).rejects.toMatchObject({
        response: {
          code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
        },
      });
    });

    it('带 sentinel 的回复：落库 answers 只有 {provided,filled,actorType,actorId}，update 入参与序列化 SSE payload 0 命中，hook 内存收到明文', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      echoUpdate();

      const result = await service.reply(
        'aq_secret',
        { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
        'u_1',
      );

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(workerClient.permissionReply).not.toHaveBeenCalled();
      expect(prisma.worker.findUnique).not.toHaveBeenCalled();
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_secret' },
        data: {
          status: 'resolved',
          answers: {
            provided: true,
            filled: ['DB_PASSWORD'],
            actorType: 'user',
            actorId: 'u_1',
          },
        },
      });
      expect(
        JSON.stringify(prisma.agentQuestion.update.mock.calls),
      ).not.toContain(SECRET_SENTINEL);
      expect(realtime.emit.mock.calls.length).toBeGreaterThan(0);
      expect(JSON.stringify(realtime.emit.mock.calls)).not.toContain(
        SECRET_SENTINEL,
      );
      expect(JSON.stringify(result)).not.toContain(SECRET_SENTINEL);
      expect(hook).toHaveBeenCalledWith({
        outcome: 'provided',
        secrets: { DB_PASSWORD: SECRET_SENTINEL },
        actor: { type: 'user', id: 'u_1' },
      });
      expect(result.status).toBe('resolved');
      expect(result.answers).toEqual({
        provided: true,
        filled: ['DB_PASSWORD'],
        actorType: 'user',
        actorId: 'u_1',
      });
    });

    it('todo 9 sink：完整 create→reply 链路的落库入参 / SSE / 日志 / 回包落盘且 0 命中（明文只在内存钩子）', async () => {
      const logLines: string[] = [];
      const capture = (...args: unknown[]): void => {
        logLines.push(args.map(String).join(' '));
      };
      const logger = (
        service as unknown as {
          logger: Record<
            'log' | 'warn' | 'error',
            (...args: unknown[]) => void
          >;
        }
      ).logger;
      const spies = [
        jest.spyOn(logger, 'log').mockImplementation(capture),
        jest.spyOn(logger, 'warn').mockImplementation(capture),
        jest.spyOn(logger, 'error').mockImplementation(capture),
      ];
      try {
        prisma.task.findUnique.mockResolvedValue({ id: 't_1', teamId: 'tm_1' });
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_main',
          managedMode: false,
        });
        prisma.session.findFirst.mockResolvedValue({ id: 's_main' });
        prisma.session.findUnique.mockResolvedValue({ teamId: 'tm_1' });
        prisma.agentQuestion.create.mockResolvedValue(secretRow());
        const hook = jest.fn().mockResolvedValue(undefined);
        await service.createSecretForPlatform(
          't_1',
          {
            template: 'mysql -h db -u root -p{{DB_PASSWORD}}',
            variables: [{ name: 'DB_PASSWORD', secret: true }],
            reason: '导出订单表',
          },
          { agentId: 'a_1', onSecretResolved: hook },
        );
        prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
        echoUpdate();

        const replyResult = await service.reply(
          'aq_secret',
          { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
          'u_1',
        );

        const sinks: Array<readonly [string, string]> = [
          [
            'question-create.json',
            JSON.stringify(prisma.agentQuestion.create.mock.calls, null, 2),
          ],
          [
            'question-answers.json',
            JSON.stringify(prisma.agentQuestion.update.mock.calls, null, 2),
          ],
          [
            'sse-payload.json',
            JSON.stringify(realtime.emit.mock.calls, null, 2),
          ],
          ['question-reply-result.json', JSON.stringify(replyResult, null, 2)],
          ['questions-server.log', logLines.join('\n')],
        ];
        for (const [file, text] of sinks) {
          expect(text.split(SECRET_SENTINEL).length - 1).toBe(0);
          dumpSink(file, text);
        }
        expect(prisma.agentQuestion.create.mock.calls.length).toBeGreaterThan(
          0,
        );
        expect(logLines.length).toBeGreaterThan(0);
        expect(hook).toHaveBeenCalledWith(
          expect.objectContaining({
            secrets: { DB_PASSWORD: SECRET_SENTINEL },
          }),
        );
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
    });

    it('{secrets:null} → 取消：终态 rejected + hook outcome=cancelled + 不执行命令（不触 worker）', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      echoUpdate();

      const result = await service.reply(
        'aq_secret',
        { secrets: null } as ReplyQuestionDto,
        'u_1',
      );

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(prisma.worker.findUnique).not.toHaveBeenCalled();
      expect(prisma.agentQuestion.update).toHaveBeenCalledWith({
        where: { id: 'aq_secret' },
        data: {
          status: 'rejected',
          answers: {
            provided: false,
            filled: [],
            actorType: 'user',
            actorId: 'u_1',
          },
        },
      });
      expect(hook).toHaveBeenCalledWith({
        outcome: 'cancelled',
        secrets: null,
        actor: { type: 'user', id: 'u_1' },
      });
      expect(result.status).toBe('rejected');
    });

    it('钩子抛出含 sentinel 的错误 → logger.error 落盘前精确脱敏（0 命中）且收敛照常完成', async () => {
      const hook = await createSecretQuestion();
      hook.mockRejectedValue(new Error(`worker failed: ${SECRET_SENTINEL}`));
      const errSpy = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      echoUpdate();

      const result = await service.reply(
        'aq_secret',
        { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
        'u_1',
      );

      const logged = errSpy.mock.calls
        .map((call: unknown[]) => call.map(String).join(' '))
        .join('\n');
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(logged).toContain('***');
      expect(logged).not.toContain(SECRET_SENTINEL);
      expect(result.status).toBe('resolved');
      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(JSON.stringify(realtime.emit.mock.calls)).not.toContain(
        SECRET_SENTINEL,
      );
      errSpy.mockRestore();
    });

    it('缺 secrets（字段未携带）→ 400 QUESTION_INVALID_REPLY（不落库、不触发钩子）', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());

      await expect(
        service.reply('aq_secret', {} as ReplyQuestionDto, 'u_1'),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_INVALID_REPLY },
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
      expect(workerClient.questionReply).not.toHaveBeenCalled();
    });

    it('未声明变量（secrets 带 content 未声明的 key）→ 400 QUESTION_INVALID_REPLY', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());

      await expect(
        service.reply(
          'aq_secret',
          { secrets: { ROOT_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
          'u_1',
        ),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_INVALID_REPLY },
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
      expect(JSON.stringify(realtime.emit.mock.calls)).not.toContain(
        SECRET_SENTINEL,
      );
    });

    it('已声明变量缺值（secrets:{}）→ 400 QUESTION_INVALID_REPLY', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());

      await expect(
        service.reply('aq_secret', { secrets: {} } as ReplyQuestionDto, 'u_1'),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_INVALID_REPLY },
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    });

    it('终态重复回复（已 resolved）→ 400 QUESTION_ALREADY_RESOLVED（不再触发钩子）', async () => {
      const hook = await createSecretQuestion();
      prisma.agentQuestion.findUnique.mockResolvedValue(
        secretRow({ status: 'resolved' }),
      );

      await expect(
        service.reply(
          'aq_secret',
          { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
          'u_1',
        ),
      ).rejects.toMatchObject({
        response: { code: QUESTIONS_ERRORS.QUESTION_ALREADY_RESOLVED },
      });
      expect(prisma.agentQuestion.update).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
      expect(workerClient.questionReply).not.toHaveBeenCalled();
    });

    it('secret source 即使被送进 forwardReply 也走平台旁路：不查 worker、不调 questionReply、不落明文', async () => {
      const hook = await createSecretQuestion();
      echoUpdate();

      const result = await (service as any).forwardReply(
        secretRow(),
        { secrets: { DB_PASSWORD: SECRET_SENTINEL } },
        { type: 'user', id: 'u_1' },
      );

      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(prisma.worker.findUnique).not.toHaveBeenCalled();
      expect(
        JSON.stringify(prisma.agentQuestion.update.mock.calls),
      ).not.toContain(SECRET_SENTINEL);
      expect(hook).toHaveBeenCalledWith({
        outcome: 'provided',
        secrets: { DB_PASSWORD: SECRET_SENTINEL },
        actor: { type: 'user', id: 'u_1' },
      });
      expect(result.status).toBe('resolved');
    });

    it('钩子未注册（进程重启丢失）→ 落库 + emit 照常，不抛错（stale pending 不悬挂）', async () => {
      prisma.agentQuestion.findUnique.mockResolvedValue(secretRow());
      echoUpdate();

      const result = await service.reply(
        'aq_secret',
        { secrets: { DB_PASSWORD: SECRET_SENTINEL } } as ReplyQuestionDto,
        'u_1',
      );

      expect(result.status).toBe('resolved');
      expect(workerClient.questionReply).not.toHaveBeenCalled();
      expect(JSON.stringify(realtime.emit.mock.calls)).not.toContain(
        SECRET_SENTINEL,
      );
    });
  });
  // ==================================================================
  // T8：§4.2 两条「不得回退」结论的回归钉死
  // ==================================================================

  describe('T8 冷评审已验证结论的回归钉死', () => {
    const SERVICE_PATH = path.resolve(__dirname, './questions.service.ts');

    /**
     * 检测谓词（刻意**不是**「grep `AgentQuestionDto` 出现处」）。
     *
     * 选 `managedMode` 作锚，因为它是 `AgentQuestionDto` 的**必填**字段
     * （questions.service.ts:47）⇒ 任何新的 DTO 产出点若漏掉它就**编译不过**。
     * 所以「行首 `managedMode:` 的出现处」= DTO 产出点。
     *
     * 三条必须一起成立，缺一即误判：
     * 1. **行首锚**（`/^\s*managedMode:/`）——排除 prisma 查询里的行内写法
     *    `select: { id: true, managedMode: true }`（:220），那是 DB 列不是 DTO 字段；
     * 2. **不是类型声明**（行尾无 `;`）——排除 `AgentQuestionDto` 接口体里的
     *    `managedMode: boolean;`（:47），那是声明不是产出；
     * 3. **必填 + 12 字段** ⇒ DTO 字面量不可能挤进一行，prettier 必换行 ⇒ 行首锚不会漏。
     *
     * 刻意**不**检测：import 行、返回类型标注、入参位置、任何 spec 引用。
     */
    const dtoProductionSites = (): Array<{ line: number; text: string }> => {
      const src = fs.readFileSync(SERVICE_PATH, 'utf8');
      const out: Array<{ line: number; text: string }> = [];
      src.split('\n').forEach((text, i) => {
        if (/^\s*managedMode:/.test(text) && !/;\s*$/.test(text)) {
          out.push({ line: i + 1, text });
        }
      });
      return out;
    };

    it('验收①：`AgentQuestionDto` 产出点唯一（仅 toDto 内），新增第二条产 DTO 路径即红', () => {
      const sites = dtoProductionSites();
      expect(sites).toHaveLength(1);
      // 唯一产出点必须落在 toDto 方法体内（toDto 是私有方法，toDtoOfDto 之类不算）
      const src = fs.readFileSync(SERVICE_PATH, 'utf8');
      const toDtoStart = src.indexOf('private toDto(');
      expect(toDtoStart).toBeGreaterThan(-1);
      const offsetOf = (line: number): number =>
        src
          .split('\n')
          .slice(0, line - 1)
          .join('\n').length;
      expect(offsetOf(sites[0].line)).toBeGreaterThan(toDtoStart);
    });

    it('验收①自证：临时加第二产出点必须让上一条变红（谓词不是恒绿）', () => {
      const src = fs.readFileSync(SERVICE_PATH, 'utf8');
      // 在 createSecretForPlatform 的 prisma.create 之前插一条「像 DTO 的返回路径」
      const anchor = '    const row = await this.prisma.agentQuestion.create({';
      expect(src).toContain(anchor);
      const mutant = src.replace(
        anchor,
        [
          '    const mutatedDtoProbe: AgentQuestionDto = {',
          '      id,',
          '      requestId,',
          '      taskId,',
          '      agentId: "",',
          '      kind: "question",',
          '      content: {},',
          '      status: "pending",',
          '      answers: null,',
          '      managedMode: false,',
          '      createdAt: new Date(),',
          '      updatedAt: new Date(),',
          '    };',
          '    void mutatedDtoProbe;',
          anchor,
        ].join('\n'),
      );
      const probe = path.join(__dirname, '__t8_mutation_probe.service.ts');
      try {
        fs.writeFileSync(probe, mutant, 'utf8');
        const mutantSites = ((): number => {
          const text = fs.readFileSync(probe, 'utf8');
          return text
            .split('\n')
            .filter((l) => /^\s*managedMode:/.test(l) && !/;\s*$/.test(l))
            .length;
        })();
        // 变异后产出点 = 2 ⇒ 原断言的 toHaveLength(1) 必红
        expect(mutantSites).toBe(2);
      } finally {
        fs.rmSync(probe, { force: true });
      }
    });

    it('验收①边界：谓词不误伤 import / 返回类型标注 / 入参 / spec 引用', () => {
      // 这些都不该被算成产出点：它们都不在 questions.service.ts 的 DTO 字面量里
      const sites = dtoProductionSites();
      expect(sites).toHaveLength(1);
      // 该唯一产出点的行内容就是 DTO 字段，不是 import/类型
      expect(sites[0].text).not.toMatch(/import|interface|boolean|;\s*$/);
    });
  });
});
