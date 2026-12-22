import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CHANNEL_TYPE,
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
} from '../common/constants/event.constants';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import {
  WorkerDispatcher,
  MAX_SILENT_WAKE_ATTEMPTS,
} from '../chat/worker-dispatcher';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { FileStorageService } from '../uploads/uploads.service';
import {
  WorkerClient,
  WorkerUnavailableException,
} from '../workers/worker.client';
import { PLATFORM_MCP_ERRORS } from './platform-mcp.constants';
import {
  layerBudgetTable,
  SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS,
  SECRET_COMMAND_DISPOSITION,
  SECRET_COMMAND_INPUT_BUDGET_MS,
  SECRET_COMMAND_MAX_TIMEOUT_SEC,
  SECRET_COMMAND_REQUEST_SLACK_MS,
  SECRET_COMMAND_SERVER_MAX_BUDGET_MS,
  SECRET_COMMAND_TIMEOUT_LAYER,
  SECRET_COMMAND_TOTAL_BUDGET_MS,
  SECRET_COMMAND_TRANSPORT_MARGIN_MS,
  secretCommandBudgetHeaderValue,
  secretCommandLayerTag,
} from './platform-mcp.constants';
import * as platformConstants from './platform-mcp.constants';
import { SKILL_ERRORS } from '../common/constants/skill.constants';
import { TASK_ERRORS } from '../common/constants/task.constants';
import { SkillsService } from '../skills/skills.service';
import { GitReposService } from '../git-repos/git-repos.service';
import { PlatformMcpService } from './platform-mcp.service';
import {
  buildPlatformMcpTools,
  memoryArchiveSchema,
  memoryMergeSchema,
  memorySaveSchema,
  memoryUpdateSchema,
  SECRET_COMMAND_SCHEMA,
} from './platform-mcp.tools';
import { IssuesService } from '../issues/issues.service';
import { TasksService } from '../tasks/tasks.service';
import {
  NotificationChannelNotBoundError,
  NotificationChannelNotFoundError,
} from '../notifications/notification-dispatcher.service';
import { TeamsService } from '../teams/teams.service';
import { QuestionsService } from '../questions/questions.service';
import {
  QUESTION_CONFIRM_INTEGRITY_ERRORS,
  SECRET_INPUT_BUDGET_MS,
} from '../questions/questions.constants';
import { NotificationDispatcherService } from '../notifications/notification-dispatcher.service';
import { ExecutionPolicyService } from '../execution-policies/execution-policy.service';
import { MessageReceiptsService } from '../chat/message-receipts.service';
import { ExternalQuestionLedgerService } from '../chat/external-question-ledger.service';
import { HookService } from '../triggers/hook.service';

describe('PlatformMcpService', () => {
  let service: PlatformMcpService;
  let prisma: {
    session: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    chatChannel: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
    };
    message: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      groupBy: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
    externalUser: { findMany: jest.Mock };
    teamMessageChannel: { findMany: jest.Mock };
    memberMessageChannel: { findMany: jest.Mock };
    messageChannel: { findUnique: jest.Mock };
    artifact: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    artifactVersion: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      findFirst: jest.Mock;
    };
    task: { findUnique: jest.Mock; findMany: jest.Mock; update: jest.Mock };
    team: { findUnique: jest.Mock };
    teamMember: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    teamUserMember: { findMany: jest.Mock };
    projectMember: { findMany: jest.Mock };
    project: { findMany: jest.Mock };
    worker: { findUnique: jest.Mock };
    memory: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    agent: { findUnique: jest.Mock };
    agentRole: { findUnique: jest.Mock };
    agentQuestion: { findMany: jest.Mock };
    plan: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      upsert: jest.Mock;
      update: jest.Mock;
    };
    planTask: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      deleteMany: jest.Mock;
    };
    hook: { findUnique: jest.Mock };
    $transaction: jest.Mock;
  };
  let idGen: { nextId: jest.Mock };
  let realtime: { broadcast: jest.Mock };
  let workerClient: { fetchFile: jest.Mock; runSecretCommand: jest.Mock };
  let workerDispatcher: {
    dispatchAgentMention: jest.Mock;
    isAgentExecuting: jest.Mock;
    keepAliveSession: jest.Mock;
  };
  let artifactsService: { append: jest.Mock; archiveFile: jest.Mock };
  let issuesService: {
    createByAgent: jest.Mock;
    findAllByAgent: jest.Mock;
    findOneByAgent: jest.Mock;
    updateByAgent: jest.Mock;
    transitionByAgent: jest.Mock;
  };
  let tasksService: {
    transitionByAgent: jest.Mock;
    updateTeam: jest.Mock;
    createByAgent: jest.Mock;
  };
  let teamsService: { addMember: jest.Mock };
  let questionsService: {
    confirmByAgent: jest.Mock;
    createForPlatform: jest.Mock;
    createSecretForPlatform: jest.Mock;
    reply: jest.Mock;
  };
  let skillsService: {
    create: jest.Mock;
    findAll: jest.Mock;
    findContent: jest.Mock;
    update: jest.Mock;
    remove: jest.Mock;
  };
  let gitReposService: { findAll: jest.Mock };
  let plansService: { assignReviewer: jest.Mock };
  let outboundDispatcher: { sendToChannelByIdOrName: jest.Mock };
  let executionPolicyService: {
    resolveByRole: jest.Mock;
    resolveByAgent: jest.Mock;
  };
  let receiptsService: {
    countPending: jest.Mock;
    settleByReference: jest.Mock;
    settleQuestionReceiptsAfterMainPost: jest.Mock;
    ackPendingFor: jest.Mock;
    countPendingFor: jest.Mock;
  };
  let hookService: { cancelHook: jest.Mock; registerHook: jest.Mock };
  let externalQuestionsService: { settleByReply: jest.Mock };
  const allowPolicy = () => {
    executionPolicyService.resolveByRole.mockResolvedValue({
      policyId: 'ep_developer',
      policyName: '开发者策略',
      agentName: 'vteam-developer',
      permission: { edit: 'allow', bash: 'ask' },
      correction: { scopeSummary: '开发者边界' },
    });
  };

  const taskId = 't_0000000001';
  const workerId = 'w_0000000001';
  const channelId = 'c_0000000001';
  const ctx = { workerId };
  /** 调用方 Agent（senderId 落库目标；session.agentId 对齐）。 */
  const senderAgentId = 'a_sender';
  /** 调用方成员 id（tmm_ 前缀；session.teamMemberId 对齐，senderInstanceId 落库目标）。 */
  const senderInstanceId = 'tmm_sender';

  /** 归属校验通过：该 worker 有任务归属团队的团队会话（绑定成员 tmm_sender + agentId=a_sender）。 */
  const allowWorker = () => {
    prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      agentId: senderAgentId,
      teamMemberId: senderInstanceId,
    });
  };

  /** 归属校验通过（指定成员）：session.teamMemberId 绑定指定成员 id（多成员/跨成员权限用例）。 */
  const allowWorkerAs = (instanceId: string) => {
    prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
    prisma.session.findFirst.mockResolvedValue({
      id: 's_1',
      agentId: senderAgentId,
      teamMemberId: instanceId,
    });
  };

  /** 归属校验失败：无 Session（防跨任务；任务归属团队先行，拒绝落在会话检查）。 */
  const denyWorker = () => {
    prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
    prisma.session.findFirst.mockResolvedValue(null);
    prisma.teamMember.findFirst.mockResolvedValue(null);
    prisma.session.findMany.mockResolvedValue([]);
    // resolveCallerSeat：worker 上没有任何会话 → 无法判定身份
    prisma.session.findMany.mockResolvedValue([]);
    // tmm_ 路径的跨群放宽要求「席位属于该团队」；这里显式置空 = 不属于 → 仍 403
    prisma.teamMember.findFirst.mockResolvedValue(null);
    prisma.teamMember.findUnique.mockResolvedValue(null);
  };

  beforeEach(async () => {
    prisma = {
      session: {
        findFirst: jest.fn(),
        // 批次 A1：目标团队会话状态探针（uk_sessions_team_member = teamId|memberId）。
        findUnique: jest.fn().mockResolvedValue({ status: 'running' }),
        // resolveCallerSeat（2026-11-17）：省略 selfInstanceId 时按 worker 会话推断身份。
        // 默认给一条「tmm_sender 的会话」让主路径走通；「无会话 → 403」的用例用 denyWorker() 置空。
        findMany: jest.fn(async () => [
          { id: 's_default', teamMemberId: 'tmm_sender' },
        ]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      chatChannel: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockRejectedValue(new Error('not configured')),
      },
      message: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        // team_view 外部用户目录聚合（task-4）：默认无 external 消息
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
      },
      // team_view externalUsers：默认无外部用户实体
      externalUser: { findMany: jest.fn().mockResolvedValue([]) },
      teamMessageChannel: { findMany: jest.fn() },
      // 成员级入站渠道绑定（2026-11-13）：默认无绑定
      memberMessageChannel: { findMany: jest.fn().mockResolvedValue([]) },
      messageChannel: { findUnique: jest.fn() },
      artifact: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      artifactVersion: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        findFirst: jest.fn(),
      },
      task: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
      team: { findUnique: jest.fn() },
      teamMember: {
        // resolveCallerSeat（2026-11-17）：席位/成员两种显式入参都要能定位到席位。
        // 默认按查询条件回显（tmm_ 用 id、mbr_ 用 memberId），并挂一个稳定 memberId，
        // 使既有用例（传 tmm_sender）语义不变；需要「不属于该团队」的用例自行覆盖为 null。
        findFirst: jest.fn(async (q: any) => ({
          id: q?.where?.id ?? 'tmm_sender',
          memberId: q?.where?.memberId ?? 'mbr_sender',
        })),
        findMany: jest.fn(),
        findUnique: jest.fn(async (q: any) => ({
          id: q?.where?.id ?? 'tmm_sender',
          memberId: 'mbr_sender',
        })),
        update: jest.fn(),
      },
      teamUserMember: { findMany: jest.fn() },
      projectMember: { findMany: jest.fn() },
      project: { findMany: jest.fn() },
      worker: { findUnique: jest.fn() },
      memory: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      agent: { findUnique: jest.fn() },
      agentRole: { findUnique: jest.fn() },
      agentQuestion: { findMany: jest.fn() },
      plan: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
      },
      planTask: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        deleteMany: jest.fn(),
      },
      hook: { findUnique: jest.fn() },
      $transaction: jest.fn(),
    };
    // FR-41：$transaction 直接透传回调（tx 复用 prisma mock），事务内查询可断言
    prisma.$transaction.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma),
    );
    idGen = { nextId: jest.fn() };
    realtime = { broadcast: jest.fn().mockResolvedValue({ id: 'ev_1' }) };
    workerClient = {
      fetchFile: jest.fn(),
      runSecretCommand: jest.fn(),
    };
    workerDispatcher = {
      dispatchAgentMention: jest.fn().mockResolvedValue(undefined),
      // 默认无注册记录 → 回退 findFirst 原校验路径（单测隔离，不依赖 dispatch 时序）
      isAgentExecuting: jest.fn().mockReturnValue(null),
      keepAliveSession: jest.fn().mockResolvedValue(undefined),
    };
    artifactsService = { append: jest.fn(), archiveFile: jest.fn() };
    issuesService = {
      createByAgent: jest.fn(),
      findAllByAgent: jest.fn(),
      findOneByAgent: jest.fn(),
      updateByAgent: jest.fn(),
      transitionByAgent: jest.fn(),
    };
    tasksService = {
      transitionByAgent: jest.fn(),
      updateTeam: jest.fn(),
      createByAgent: jest.fn(),
    };
    teamsService = {
      addMember: jest.fn().mockResolvedValue({ id: 'tmm_new' }),
    };
    questionsService = {
      confirmByAgent: jest.fn(),
      createForPlatform: jest.fn(),
      createSecretForPlatform: jest.fn(),
      reply: jest.fn(),
    };
    skillsService = {
      create: jest.fn(),
      findAll: jest.fn(),
      findContent: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
    };
    gitReposService = { findAll: jest.fn().mockResolvedValue([]) };
    plansService = { assignReviewer: jest.fn() };
    outboundDispatcher = {
      sendToChannelByIdOrName: jest.fn().mockResolvedValue(undefined),
    };
    executionPolicyService = {
      resolveByRole: jest.fn(),
      // slice 3 突变检测：resolveByAgent 保留为 spy（my_profile 不得再读执行 Agent 策略）。
      resolveByAgent: jest.fn(),
    };
    receiptsService = {
      countPending: jest.fn().mockResolvedValue({ pending: 0, total: 0 }),
      settleByReference: jest.fn().mockResolvedValue(0),
      settleQuestionReceiptsAfterMainPost: jest.fn().mockResolvedValue(0),
      ackPendingFor: jest.fn().mockResolvedValue(0),
      countPendingFor: jest.fn().mockResolvedValue(0),
    };
    hookService = {
      cancelHook: jest.fn(),
      registerHook: jest.fn(),
    };
    externalQuestionsService = {
      settleByReply: jest.fn().mockResolvedValue({ settled: 1 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformMcpService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
        { provide: RealtimeService, useValue: realtime },
        { provide: WorkerClient, useValue: workerClient },
        { provide: WorkerDispatcher, useValue: workerDispatcher },
        { provide: ArtifactsService, useValue: artifactsService },
        { provide: IssuesService, useValue: issuesService },
        { provide: TasksService, useValue: tasksService },
        { provide: TeamsService, useValue: teamsService },
        { provide: QuestionsService, useValue: questionsService },
        {
          provide: NotificationDispatcherService,
          useValue: outboundDispatcher,
        },
        { provide: ExecutionPolicyService, useValue: executionPolicyService },
        { provide: SkillsService, useValue: skillsService },
        { provide: GitReposService, useValue: gitReposService },
        { provide: MessageReceiptsService, useValue: receiptsService },
        { provide: HookService, useValue: hookService },
        {
          provide: ExternalQuestionLedgerService,
          useValue: externalQuestionsService,
        },
      ],
    }).compile();

    service = module.get(PlatformMcpService);
  });

  /** 断言目标方法抛出带指定错误码的 ForbiddenException/NotFoundException。 */
  const expectCode = (
    promise: Promise<unknown>,
    ctor:
      | typeof ForbiddenException
      | typeof NotFoundException
      | typeof BadRequestException,
    code: string,
  ) =>
    promise.then(
      () => {
        throw new Error('应当抛出异常');
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(ctor);
        expect((err as { getResponse(): unknown }).getResponse()).toMatchObject(
          {
            code,
          },
        );
      },
    );

  describe('归属校验（每个工具 tools/call 前置）', () => {
    it('缺 workerId → 403 PLATFORM_MCP_MISSING_WORKER_ID', async () => {
      await expectCode(
        service.chatHistory({ workerId: '' }, { taskId }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.MISSING_WORKER_ID,
      );
    });

    it('worker 无该任务 Session → 403 PLATFORM_MCP_FORBIDDEN（防跨任务）', async () => {
      denyWorker();
      await expectCode(
        service.chatHistory(ctx, { taskId }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      // resolveCallerSeat（2026-11-17）：省略 selfInstanceId 时按 worker 会话推断身份，
      // 走 session.findMany（取最近 1~2 条判唯一），不再按 (teamId, workerId) 查单条。
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
    });

    it('四个工具共用同一归属校验', async () => {
      denyWorker();
      await expectCode(
        service.doclib(ctx, { taskId }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      await expectCode(
        service.taskContext(ctx, { taskId }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      await expectCode(
        service.groupPost(ctx, {
          taskId,
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
    });

    it('落库类工具 selfInstanceId 与 session.teamMemberId 不一致 → 403 PLATFORM_MCP_FORBIDDEN（防冒充）', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findFirst.mockResolvedValue({
        id: 's_1',
        agentId: 'a_other',
        teamMemberId: 'tmm_other',
      });
      await expectCode(
        service.groupPost(ctx, {
          taskId,
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'text',
          title: 'x',
          content: 'c',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(artifactsService.append).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('多实例任务：selfInstanceId 精确匹配自身会话（where 含 OR），合法成员放行到工具逻辑', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue({
        id: 'm_0000000100',
        channelId,
        senderType: SENDER_TYPE.agent,
        senderId: senderAgentId,
        content: { text: 'x', parts: [] },
        mentions: null,
        attachmentUrl: null,
        attachmentName: null,
        attachmentType: null,
        status: MESSAGE_STATUS.sent,
        createdAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: senderAgentId,
      } as any);

      await service.groupPost(ctx, {
        taskId,
        content: 'x',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.session.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { teamId: 'tm_1', workerId, teamMemberId: senderInstanceId },
        }),
      );
      expect(prisma.message.create).toHaveBeenCalled();
    });
  });

  describe('chat_history', () => {
    it('返回群聊历史消息（text 从 content Json 提取，默认取最近 20 条倒序取正序回）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([
        {
          id: 'm_0000000002',
          senderType: SENDER_TYPE.agent,
          senderId: null,
          content: { text: '收到', parts: [] },
          createdAt: new Date('2026-08-07T00:00:01Z'),
        },
        {
          id: 'm_0000000001',
          senderType: SENDER_TYPE.user,
          senderId: 'u_1',
          content: { text: '你好', parts: [] },
          createdAt: new Date('2026-08-07T00:00:00Z'),
        },
      ]);
      prisma.message.count.mockResolvedValue(2);

      const result = await service.chatHistory(ctx, { taskId });

      expect(result).toEqual({
        items: [
          {
            id: 'm_0000000001',
            senderType: 'user',
            senderId: 'u_1',
            text: '你好',
            attachments: [],
            attachmentUrl: null,
            attachmentName: null,
            attachmentType: null,
            senderInstanceId: null,
            createdAt: '2026-08-07T00:00:00.000Z',
          },
          {
            id: 'm_0000000002',
            senderType: 'agent',
            senderId: null,
            text: '收到',
            attachments: [],
            attachmentUrl: null,
            attachmentName: null,
            attachmentType: null,
            senderInstanceId: null,
            createdAt: '2026-08-07T00:00:01.000Z',
          },
        ],
        truncated: false,
        total: 2,
        nextBeforeId: null,
      });
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_1',
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
        select: { id: true },
      });
      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { channelId },
        orderBy: { id: 'desc' },
        take: 21,
      });
      expect(prisma.message.count).toHaveBeenCalledWith({
        where: { channelId },
      });
    });

    it('旧单附件三字段行（无新列）→ attachments 回退为单元素数组，旧三字段保留', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([
        {
          id: 'm_0000000021',
          senderType: SENDER_TYPE.agent,
          senderId: 'a_1',
          senderInstanceId: 'tmm_1',
          content: { text: '已读取', parts: [] },
          attachmentUrl: null,
          attachmentName: null,
          attachmentType: null,
          createdAt: new Date('2026-08-07T00:00:03Z'),
        },
        {
          id: 'm_0000000020',
          senderType: SENDER_TYPE.user,
          senderId: 'u_1',
          senderInstanceId: null,
          content: { text: '见附件', parts: [] },
          attachmentUrl: '/uploads/uuid-1.png',
          attachmentName: '截图.png',
          attachmentType: 'png',
          createdAt: new Date('2026-08-07T00:00:02Z'),
        },
      ]);

      const result = await service.chatHistory(ctx, { taskId });

      expect(result.items[0]).toEqual({
        id: 'm_0000000020',
        senderType: 'user',
        senderId: 'u_1',
        text: '见附件',
        attachments: [
          { url: '/uploads/uuid-1.png', name: '截图.png', ext: 'png' },
        ],
        attachmentUrl: '/uploads/uuid-1.png',
        attachmentName: '截图.png',
        attachmentType: 'png',
        senderInstanceId: null,
        createdAt: '2026-08-07T00:00:02.000Z',
      });
      expect(result.items[1].attachments).toEqual([]);
      expect(result.items[1].senderInstanceId).toBe('tmm_1');
    });

    it('多附件（新列）+ 非法条目丢弃：chat_history 透出全部合法附件 + 首附件三字段', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([
        {
          id: 'm_0000000030',
          senderType: SENDER_TYPE.user,
          senderId: 'u_1',
          senderInstanceId: null,
          content: { text: '两个文件', parts: [] },
          // 新列：第 2 条缺 url（非法）→ helper 丢弃；第 3 条与第 1 条同 url → 去重
          attachments: [
            { url: '/uploads/a.png', name: '图A.png', ext: 'png', size: 1024 },
            { name: '没有地址.txt' },
            { url: '/uploads/a.png', name: '重复.png', ext: 'png' },
            { url: '/uploads/b.zip', name: '包.zip', ext: 'zip', size: 2048 },
          ],
          // 旧三字段为双写投影（= 首个附件）
          attachmentUrl: '/uploads/a.png',
          attachmentName: '图A.png',
          attachmentType: 'png',
          createdAt: new Date('2026-08-07T00:00:04Z'),
        },
      ]);

      const result = await service.chatHistory(ctx, { taskId });

      expect(result.items[0].attachments).toEqual([
        { url: '/uploads/a.png', name: '图A.png', ext: 'png', size: 1024 },
        { url: '/uploads/b.zip', name: '包.zip', ext: 'zip', size: 2048 },
      ]);
      expect(result.items[0]).toMatchObject({
        attachmentUrl: '/uploads/a.png',
        attachmentName: '图A.png',
        attachmentType: 'png',
      });
    });

    it('sinceId 游标过滤 + limit 分页透传（正序续拉，多取 1 条探底）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);

      await service.chatHistory(ctx, {
        taskId,
        sinceId: 'm_0000000010',
        limit: 20,
      });

      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { channelId, id: { gt: 'm_0000000010' } },
        orderBy: { id: 'asc' },
        take: 21,
      });
    });

    it('limit 越界收敛（>100 → 100，<=0 → 1，非法 → 20）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);

      await service.chatHistory(ctx, { taskId, limit: 999 });
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 101 }),
      );
      await service.chatHistory(ctx, { taskId, limit: 0 });
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 2 }),
      );
      await service.chatHistory(ctx, { taskId, limit: Number.NaN });
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 21 }),
      );
    });

    it('任务无 team_group 频道 → 404 PLATFORM_MCP_CHANNEL_NOT_FOUND（不回退任务频道）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue(null);
      await expectCode(
        service.chatHistory(ctx, { taskId }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
      );
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledTimes(1);
    });
  });

  describe('chat_history 分页契约（plan-review todo 10：默认 20/截断标记/64KB 红线）', () => {
    /** 分页页形态（实现前 service 仍返回数组，此处经 unknown 收窄以便 failing-first 不编译红）。 */
    type ChatPage = {
      items: { id: string; text: string }[];
      truncated: boolean;
      total: number;
      nextBeforeId: string | null;
    };
    const asPage = (v: unknown) => v as unknown as ChatPage;
    const pageArgs = (a: object) =>
      a as unknown as Parameters<typeof service.chatHistory>[1];
    const histRow = (n: number, text = `消息${n}`) => ({
      id: `m_${String(n).padStart(10, '0')}`,
      senderType: SENDER_TYPE.user,
      senderId: 'u_1',
      senderInstanceId: null,
      content: { text, parts: [] },
      attachmentUrl: null,
      attachmentName: null,
      attachmentType: null,
      createdAt: new Date('2026-08-07T00:00:00Z'),
    });

    it('无 limit 调用返回 {items, truncated, total, nextBeforeId} 且默认取最近 20 条', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => histRow(i + 1)),
      );
      prisma.message.count.mockResolvedValue(20);

      const result = asPage(await service.chatHistory(ctx, { taskId }));

      expect(result.total).toBe(20);
      expect(result.truncated).toBe(false);
      expect(result.nextBeforeId).toBeNull();
      expect(result.items).toHaveLength(20);
      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { channelId },
        orderBy: { id: 'desc' },
        take: 21,
      });
      expect(prisma.message.count).toHaveBeenCalledWith({
        where: { channelId },
      });
    });

    it('超量时 truncated=true 且 items 截断到 limit（多取 1 条探底，不多查一次），nextBeforeId=本页首条', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue(
        Array.from({ length: 21 }, (_, i) => histRow(i + 1)),
      );
      prisma.message.count.mockResolvedValue(25);

      const result = asPage(await service.chatHistory(ctx, { taskId }));

      expect(result.truncated).toBe(true);
      expect(result.total).toBe(25);
      expect(result.items).toHaveLength(20);
      // 回溯游标 = 本页首条（倒序窗口已反转为时间正序，首条即最旧一条）
      expect(result.nextBeforeId).toBe(result.items[0].id);
    });

    it('beforeId 倒序翻页：仅取 id 小于游标的消息，第二页拿到余量', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, i) => histRow(i + 1)),
      );
      prisma.message.count.mockResolvedValue(25);

      const result = asPage(
        await service.chatHistory(
          ctx,
          pageArgs({ taskId, beforeId: 'm_0000000021' }),
        ),
      );

      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { channelId, id: { lt: 'm_0000000021' } },
        orderBy: { id: 'desc' },
        take: 21,
      });
      expect(result.items).toHaveLength(5);
      expect(result.truncated).toBe(false);
      expect(result.nextBeforeId).toBeNull();
      expect(result.total).toBe(25);
    });

    it('响应硬上限 64KB：单条超长消息截断文本并打标记，不做 LLM 摘要', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([
        histRow(1, 'x'.repeat(70 * 1024)),
      ]);
      prisma.message.count.mockResolvedValue(1);

      const result = asPage(await service.chatHistory(ctx, { taskId }));

      const size = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(size).toBeLessThanOrEqual(64 * 1024);
      expect(result.truncated).toBe(true);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].text).toContain('[truncated]');
      expect(result.items[0].text).not.toContain('摘要');
      expect(result.nextBeforeId).toBe(result.items[0].id);
    });

    it('64KB 上限裁掉多条：truncated=true 且 nextBeforeId 指向保留窗口的最旧一条（可 beforeId 回溯）', async () => {
      // 复现 2026-12-08 日报统计场景：limit 远大于可容纳条数时，真正生效的是
      // 字节上限——旧实现只有 truncated=true 无任何回溯指引，调用方（PM）误用
      // sinceId 永远翻不回去。新契约：nextBeforeId = 保留窗口首条 id。
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      // 10 条 × ~15KB（倒序 = DB desc 返回序），64KB 只装得下约 4 条
      prisma.message.findMany.mockResolvedValue(
        Array.from({ length: 10 }, (_, i) =>
          histRow(10 - i, 'x'.repeat(15 * 1024)),
        ),
      );
      prisma.message.count.mockResolvedValue(10);

      const result = asPage(
        await service.chatHistory(ctx, { taskId, limit: 100 }),
      );

      expect(result.total).toBe(10);
      expect(result.truncated).toBe(true);
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.length).toBeLessThan(10);
      const size = Buffer.byteLength(JSON.stringify(result), 'utf8');
      expect(size).toBeLessThanOrEqual(64 * 1024);
      // 回溯游标 = 保留窗口的最旧一条：beforeId=nextBeforeId 即可续拉被裁掉的部分
      expect(result.nextBeforeId).toBe(result.items[0].id);
    });

    it('sinceId 正序 + 64KB 裁剪：nextBeforeId 仍指向保留窗口最旧一条（sinceId 无法回溯时的唯一回头路）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      // 正序返回（旧→新），与 sinceId 路径的 DB asc 查询一致
      prisma.message.findMany.mockResolvedValue(
        Array.from({ length: 10 }, (_, i) =>
          histRow(i + 1, 'x'.repeat(15 * 1024)),
        ),
      );
      prisma.message.count.mockResolvedValue(10);

      const result = asPage(
        await service.chatHistory(ctx, {
          taskId,
          sinceId: 'm_0000000000',
          limit: 100,
        }),
      );

      expect(result.truncated).toBe(true);
      expect(result.nextBeforeId).toBe(result.items[0].id);
    });
  });

  describe('chat_history DM 模式（T6 D6：同团队 + 端点 + 审计）', () => {
    const dmChannel = {
      id: 'c_dm00000001',
      type: CHANNEL_TYPE.private,
      teamId: 'tm_1',
      teamMemberId: senderInstanceId,
    };
    const dmRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'm_0000000091',
      senderType: SENDER_TYPE.user,
      senderId: 'u_1',
      senderInstanceId: null,
      content: { text: '私聊你好', parts: [] },
      attachmentUrl: null,
      attachmentName: null,
      attachmentType: null,
      createdAt: new Date('2026-08-07T00:00:00Z'),
      ...overrides,
    });

    it('happy path：调用方为 DM 端点 + 同团队 → 返回私聊历史并写审计', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue(dmChannel);
      prisma.message.findMany.mockResolvedValue([dmRow()]);
      prisma.message.count.mockResolvedValue(1);
      const logSpy = jest
        .spyOn(
          (
            service as unknown as {
              logger: { log: (...args: unknown[]) => void };
            }
          ).logger,
          'log',
        )
        .mockImplementation(() => undefined);

      const result = await service.chatHistory(ctx, {
        taskId,
        teamMemberId: senderInstanceId,
        selfInstanceId: senderInstanceId,
      });

      expect(result).toEqual({
        items: [
          {
            id: 'm_0000000091',
            senderType: 'user',
            senderId: 'u_1',
            text: '私聊你好',
            attachments: [],
            attachmentUrl: null,
            attachmentName: null,
            attachmentType: null,
            senderInstanceId: null,
            createdAt: '2026-08-07T00:00:00.000Z',
          },
        ],
        truncated: false,
        total: 1,
        nextBeforeId: null,
      });
      expect(prisma.message.findMany).toHaveBeenCalledWith({
        where: { channelId: dmChannel.id },
        orderBy: { id: 'desc' },
        take: 21,
      });
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('[mcp] chat_history DM 访问'),
      );
      logSpy.mockRestore();
    });

    it('跨团队 DM → 403 PLATFORM_MCP_FORBIDDEN（频道归属他团队）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({
        ...dmChannel,
        teamId: 'tm_other',
      });
      await expectCode(
        service.chatHistory(ctx, {
          taskId,
          teamMemberId: senderInstanceId,
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it('非端点调用方 → 403（caller 不是该 DM 的 teamMemberId）', async () => {
      allowWorkerAs('tmm_other');
      prisma.chatChannel.findFirst.mockResolvedValue(dmChannel);
      await expectCode(
        service.chatHistory(ctx, {
          taskId,
          teamMemberId: senderInstanceId,
          selfInstanceId: 'tmm_other',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it('DM 模式缺 selfInstanceId → 403（禁止匿名/工作器级回退访问）', async () => {
      allowWorker();
      await expectCode(
        service.chatHistory(ctx, { taskId, teamMemberId: senderInstanceId }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it('DM 模式冒充他实例 selfInstanceId → 403（实例级绑定拒绝）', async () => {
      allowWorkerAs('tmm_other');
      prisma.chatChannel.findFirst.mockResolvedValue(dmChannel);
      await expectCode(
        service.chatHistory(ctx, {
          taskId,
          teamMemberId: senderInstanceId,
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it('DM 频道不存在 → 404 PLATFORM_MCP_CHANNEL_NOT_FOUND', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue(null);
      await expectCode(
        service.chatHistory(ctx, {
          taskId,
          teamMemberId: senderInstanceId,
          selfInstanceId: senderInstanceId,
        }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
      );
    });

    it('团队维度 DM：teamId + 端点一致 → 可读', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: senderInstanceId,
      });
      prisma.chatChannel.findFirst.mockResolvedValue(dmChannel);
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);
      const result = await service.chatHistory(ctx, {
        teamId: 'tm_1',
        teamMemberId: senderInstanceId,
        selfInstanceId: senderInstanceId,
      });
      expect(result).toEqual({
        items: [],
        truncated: false,
        total: 0,
        nextBeforeId: null,
      });
    });
  });

  describe('git_repos_list（T6 P6：授权过滤 + 脱敏）', () => {
    const viewRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'gro_0000000001',
      repoUrl: 'git@gitee.com:xishuhq/test-repo',
      credentialId: 'gc_0000000001',
      credentialName: 'gitee-main',
      authType: 'ssh_key',
      fingerprint: 'ssh-rsa AAAA****',
      revokedAt: null,
      createdAt: new Date('2026-08-08T00:00:00Z'),
      grantedAgents: [
        {
          agentId: senderAgentId,
          name: '发送者',
          permission: 'read',
          effect: 'allow',
        },
      ],
      ...overrides,
    });

    it('happy path：仅返回调用方模板 Agent 持有授权的行（脱敏，无 key）', async () => {
      allowWorkerAs(senderInstanceId);
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: senderAgentId,
      });
      gitReposService.findAll.mockResolvedValue([
        viewRow(),
        viewRow({
          id: 'gro_0000000002',
          repoUrl: 'git@gitee.com:xishuhq/other-repo',
          grantedAgents: [
            {
              agentId: 'a_other',
              name: '他人',
              permission: 'read',
              effect: 'allow',
            },
          ],
        }),
      ]);

      const result = await service.gitReposList(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
      });

      expect(result).toEqual({
        repos: [
          {
            id: 'gro_0000000001',
            repoUrl: 'git@gitee.com:xishuhq/test-repo',
            credentialName: 'gitee-main',
            authType: 'ssh_key',
            fingerprint: 'ssh-rsa AAAA****',
            permission: 'read',
            effect: 'allow',
          },
        ],
      });
      const text = JSON.stringify(result);
      expect(text).not.toContain('credentialRef');
      expect(text).not.toContain('credentialId');
    });

    it('无授权 → 空清单（不泄漏他人仓库）', async () => {
      allowWorkerAs(senderInstanceId);
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: senderAgentId,
      });
      gitReposService.findAll.mockResolvedValue([
        viewRow({
          grantedAgents: [
            {
              agentId: 'a_other',
              name: '他人',
              permission: 'read',
              effect: 'allow',
            },
          ],
        }),
      ]);
      const result = await service.gitReposList(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
      });
      expect(result).toEqual({ repos: [] });
    });

    it('归属 403：冒充他实例 selfInstanceId → 拒绝', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findFirst.mockResolvedValue({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: 'tmm_other',
      });
      await expectCode(
        service.gitReposList(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(gitReposService.findAll).not.toHaveBeenCalled();
    });

    it('成员行缺失时回退 callerId 本身作 agentId（兼容 session.agentId 形态）', async () => {
      allowWorkerAs(senderInstanceId);
      prisma.teamMember.findUnique.mockResolvedValue(null);
      gitReposService.findAll.mockResolvedValue([
        viewRow({
          grantedAgents: [
            {
              agentId: senderInstanceId,
              name: '直挂',
              permission: 'read',
              effect: 'allow',
            },
          ],
        }),
      ]);
      const result = await service.gitReposList(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
      });
      expect(result.repos).toHaveLength(1);
    });
  });

  describe('doclib', () => {
    it('无 artifactId → 产出物清单（id/type/title/category/currentVersion/updatedAt）', async () => {
      allowWorker();
      prisma.artifact.findMany.mockResolvedValue([
        {
          id: 'a_1',
          type: 'doc',
          title: '需求文档',
          category: '需求',
          currentVersion: 2,
          updatedAt: new Date('2026-08-07T00:00:00Z'),
        },
      ]);

      const result = await service.doclib(ctx, { taskId });

      expect(prisma.artifact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { taskId } }),
      );
      expect(result).toEqual({
        artifacts: [
          {
            id: 'a_1',
            type: 'doc',
            title: '需求文档',
            category: '需求',
            currentVersion: 2,
            updatedAt: '2026-08-07T00:00:00.000Z',
          },
        ],
      });
    });

    it('清单：未设 category 的行透出 null（未分类，后向兼容）', async () => {
      allowWorker();
      prisma.artifact.findMany.mockResolvedValue([
        {
          id: 'a_2',
          type: 'text',
          title: '旧产出物',
          category: null,
          currentVersion: 1,
          updatedAt: new Date('2026-08-07T00:00:00Z'),
        },
      ]);

      const result = await service.doclib(ctx, { taskId });

      expect(result).toEqual({
        artifacts: [
          {
            id: 'a_2',
            type: 'text',
            title: '旧产出物',
            category: null,
            currentVersion: 1,
            updatedAt: '2026-08-07T00:00:00.000Z',
          },
        ],
      });
    });

    it('有 artifactId 缺省 version → 返回 currentVersion 版本全文（含 category）', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue({
        id: 'a_1',
        type: 'text',
        title: '实现说明',
        category: '实现',
        currentVersion: 1,
        updatedAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.artifactVersion.findUnique.mockResolvedValue({
        id: 'av_1',
        artifactId: 'a_1',
        version: 1,
        contentRef: '完成报表聚合与 CSV 导出…',
        filePath: null,
        sha256: null,
        acceptedFlag: false,
        authorAgentId: null,
        changeNote: null,
        createdAt: new Date('2026-08-07T00:00:00Z'),
      });

      const result = await service.doclib(ctx, { taskId, artifactId: 'a_1' });

      expect(prisma.artifactVersion.findUnique).toHaveBeenCalledWith({
        where: { artifactId_version: { artifactId: 'a_1', version: 1 } },
      });
      expect(result).toMatchObject({
        id: 'a_1',
        category: '实现',
        version: { contentRef: '完成报表聚合与 CSV 导出…', filePath: null },
      });
    });

    it('详情：未设 category 的产出物透出 null（未分类）', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue({
        id: 'a_9',
        type: 'text',
        title: '旧产出物',
        category: null,
        currentVersion: 1,
        updatedAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.artifactVersion.findUnique.mockResolvedValue({
        id: 'av_9',
        artifactId: 'a_9',
        version: 1,
        contentRef: '旧内容',
        filePath: null,
        sha256: null,
        acceptedFlag: false,
        authorAgentId: null,
        changeNote: null,
        createdAt: new Date('2026-08-07T00:00:00Z'),
      });

      const result = await service.doclib(ctx, { taskId, artifactId: 'a_9' });

      expect(result).toMatchObject({ id: 'a_9', category: null });
    });

    it('显式 version → 返回指定版本', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue({
        id: 'a_1',
        type: 'text',
        title: '实现说明',
        currentVersion: 2,
        updatedAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.artifactVersion.findUnique.mockResolvedValue({
        id: 'av_2',
        artifactId: 'a_1',
        version: 2,
        contentRef: 'v2 内容',
        filePath: null,
        sha256: null,
        acceptedFlag: false,
        authorAgentId: null,
        changeNote: null,
        createdAt: new Date('2026-08-07T00:00:00Z'),
      });

      await service.doclib(ctx, { taskId, artifactId: 'a_1', version: 2 });

      expect(prisma.artifactVersion.findUnique).toHaveBeenCalledWith({
        where: { artifactId_version: { artifactId: 'a_1', version: 2 } },
      });
    });

    it('doc/file 版本（filePath 非空）→ 附 fileUrl/fileName/fileExt', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue({
        id: 'a_1',
        type: 'file',
        title: '测试报告',
        currentVersion: 1,
        updatedAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.artifactVersion.findUnique.mockResolvedValue({
        id: 'av_1',
        artifactId: 'a_1',
        version: 1,
        contentRef: '/uploads/report.pdf',
        filePath: '/data/tasks/t_1/report.pdf',
        sha256: 'abc123',
        acceptedFlag: false,
        authorAgentId: null,
        changeNote: null,
        createdAt: new Date('2026-08-07T00:00:00Z'),
      });

      const result = await service.doclib(ctx, { taskId, artifactId: 'a_1' });

      const version = (result as { version: Record<string, unknown> }).version;
      expect(version).toMatchObject({
        contentRef: '/uploads/report.pdf',
        filePath: '/data/tasks/t_1/report.pdf',
        fileUrl: '/uploads/report.pdf',
        fileName: 'report.pdf',
        fileExt: 'pdf',
      });
    });

    it('产出物不存在或不属于该任务 → 404 PLATFORM_MCP_ARTIFACT_NOT_FOUND', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue(null);
      await expectCode(
        service.doclib(ctx, { taskId, artifactId: 'a_other' }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.ARTIFACT_NOT_FOUND,
      );
    });

    it('版本不存在 → 404 PLATFORM_MCP_VERSION_NOT_FOUND', async () => {
      allowWorker();
      prisma.artifact.findFirst.mockResolvedValue({
        id: 'a_1',
        type: 'text',
        title: 'x',
        currentVersion: 1,
        updatedAt: new Date('2026-08-07T00:00:00Z'),
      });
      prisma.artifactVersion.findUnique.mockResolvedValue(null);
      await expectCode(
        service.doclib(ctx, { taskId, artifactId: 'a_1', version: 99 }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.VERSION_NOT_FOUND,
      );
    });
  });

  describe('task_context', () => {
    it('返回任务概览 + 群聊 channelId + 团队 agentMembers（实例形状含 main 标注）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        title: '需求分析',
        description: '描述',
        status: 'in_progress',
        backgroundDocs: [{ name: '背景.md' }],
        teamId: 'tm_1',
        longRunning: true,
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_1',
      });
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_1',
          alias: '产品经理-1',
          seq: 1,
          agentId: 'ag_1',
          agent: { id: 'ag_1', name: '产品' },
          role: { key: 'product', name: '产品经理' },
        },
        {
          id: 'tmm_2',
          alias: '架构师-1',
          seq: 1,
          agentId: 'ag_2',
          agent: { id: 'ag_2', name: '架构' },
          role: { key: 'architect', name: '架构师' },
        },
      ]);

      const result = await service.taskContext(ctx, { taskId });

      expect(prisma.teamMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { teamId: 'tm_1' } }),
      );
      expect(result).toEqual({
        id: taskId,
        title: '需求分析',
        description: '描述',
        status: 'in_progress',
        mainAgentMemberId: 'tmm_1',
        backgroundDocs: [{ name: '背景.md' }],
        longRunning: true,
        channelId,
        pendingReceipts: { pending: 0, total: 0 },
        agentMembers: [
          {
            id: 'tmm_1',
            alias: '产品经理-1',
            agentId: 'ag_1',
            name: '产品',
            role: 'product',
            main: true,
          },
          {
            id: 'tmm_2',
            alias: '架构师-1',
            agentId: 'ag_2',
            name: '架构',
            role: 'architect',
            main: false,
          },
        ],
      });
    });

    it('任务不存在 → 404 PLATFORM_MCP_TASK_NOT_FOUND', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue(null);
      await expectCode(
        service.taskContext(ctx, { taskId }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
      );
    });

    it('pendingReceipts 返回回执 n/N 计数（按 taskId 查询）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        title: '需求分析',
        description: '描述',
        status: 'in_progress',
        backgroundDocs: [],
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_1',
      });
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.teamMember.findMany.mockResolvedValue([]);
      receiptsService.countPending.mockResolvedValue({ pending: 2, total: 5 });

      const result = await service.taskContext(ctx, { taskId });

      expect(receiptsService.countPending).toHaveBeenCalledWith({
        taskId,
      });
      expect(result.pendingReceipts).toEqual({ pending: 2, total: 5 });
    });
  });

  describe('group_post', () => {
    const createdMessage = {
      id: 'm_0000000100',
      channelId,
      senderType: SENDER_TYPE.agent,
      senderId: senderAgentId,
      content: { text: '结论：已完成', parts: [] },
      mentions: null,
      attachmentUrl: null,
      attachmentName: null,
      attachmentType: null,
      status: MESSAGE_STATUS.sent,
      createdAt: new Date('2026-08-07T00:00:00Z'),
    };

    beforeEach(() => {
      // resolveSenderAgentId：senderId=agent id 从 selfInstanceId 成员行解析
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: senderAgentId,
      } as any);
    });

    it('落库 agent 消息（senderId=agent id + senderInstanceId=实例 id 双写）+ 广播 chat.message.new（先落库后转发）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '结论：已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(idGen.nextId).toHaveBeenCalledWith('m');
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: {
          id: 'm_0000000100',
          channelId,
          taskId,
          senderType: SENDER_TYPE.agent,
          senderId: senderAgentId,
          senderInstanceId: senderInstanceId,
          content: { text: '结论：已完成', parts: [] },
          mentions: null,
          status: MESSAGE_STATUS.sent,
        },
      });
      expect(realtime.broadcast).toHaveBeenCalledWith(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        expect.objectContaining({
          message: expect.objectContaining({ id: 'm_0000000100' }),
        }),
        { type: 'channel', id: channelId },
      );
      expect(result).toEqual({
        messageId: 'm_0000000100',
        channelId,
        attachment: null,
      });
    });

    it('completion：群消息与主 Agent 完工回执合并为一条，不派发执行 turn', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      const auditSpy = jest
        .spyOn(service as any, 'writeJoinAuditReceipt')
        .mockResolvedValue(undefined);
      const ackSpy = jest
        .spyOn(service as any, 'ackAndDrain')
        .mockResolvedValue(undefined);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '公开结论：已完成',
        selfInstanceId: senderInstanceId,
        completion: {
          targetInstanceId: 'tmm_main',
          type: 'answer',
          stage: 'end',
        },
      });

      expect(prisma.message.create).toHaveBeenCalledTimes(1);
      expect(realtime.broadcast).toHaveBeenCalledTimes(1);
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'm_0000000100',
          teamId: 'tm_1',
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_main',
          content: '公开结论：已完成',
        }),
      );
      expect(ackSpy).toHaveBeenCalledWith({
        teamId: 'tm_1',
        mainMemberId: 'tmm_main',
        reporterInstanceId: senderInstanceId,
        text: '公开结论：已完成',
        messageId: 'm_0000000100',
      });
      expect(result).toEqual({
        messageId: 'm_0000000100',
        channelId,
        attachment: null,
        completion: {
          targetInstanceId: 'tmm_main',
          type: 'answer',
          stage: 'end',
          reason: 'join-pending',
        },
      });
    });

    it('completion 目标不是本团队主 Agent → 落库前 403', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });

      await expectCode(
        service.groupPost(ctx, {
          taskId,
          content: '不应落库的回执',
          selfInstanceId: senderInstanceId,
          completion: { targetInstanceId: 'tmm_other', stage: 'end' },
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.broadcast).not.toHaveBeenCalled();
    });

    it('2026-09-16 移除多 @ 触发：content 含 @ 成员 → 落库 mentions 但不派发（通知/留痕语义）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      // 团队实例：主 Agent（a_project_manager/鲍勃）+ 其他成员（用于 @ 前缀边界）
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_pm',
          agentId: 'a_project_manager',
          alias: '鲍勃',
          agent: { name: '项目经理' },
        },
        {
          id: 'tmm_dev',
          agentId: 'a_developer',
          alias: '刘二开',
          agent: { name: '开发者' },
        },
      ]);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '@鲍勃 请审核本次方案',
        selfInstanceId: senderInstanceId,
      });

      // mentions 落库（对齐 notify_agent 形状：instanceId+agentId+name）
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          mentions: [
            {
              type: 'agent',
              instanceId: 'tmm_pm',
              agentId: 'a_project_manager',
              name: '鲍勃',
            },
          ],
        }),
      });
      // 多 @ 自动触发已下线：需唤醒成员须显式调 notify_agent，group_post 不再派发
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(result).toEqual({
        messageId: 'm_0000000100',
        channelId,
        attachment: null,
      });
    });

    it('is_0000000015：content 无 @ 提及 → mentions 保持 null、不触发分派（普通群聊发布）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_pm',
          agentId: 'a_project_manager',
          alias: '鲍勃',
          agent: { name: '项目经理' },
        },
      ]);

      await service.groupPost(ctx, {
        taskId,
        content: '进度同步：所有需求已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ mentions: null }),
      });
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('is_0000000015：多实例 @ 前缀边界（@开发者 不误触发 @开发者-2；@开发者-2 精确命中）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_dev1',
          agentId: 'a_developer',
          alias: '开发者-1',
          agent: { name: '开发者' },
        },
        {
          id: 'tmm_dev2',
          agentId: 'a_developer',
          alias: '开发者-2',
          agent: { name: '开发者' },
        },
      ]);

      await service.groupPost(ctx, {
        taskId,
        content: '@开发者-2 请处理',
        selfInstanceId: senderInstanceId,
      });

      const mentions = prisma.message.create.mock.calls[0][0].data.mentions;
      expect(mentions).toEqual([
        {
          type: 'agent',
          instanceId: 'tmm_dev2',
          agentId: 'a_developer',
          name: '开发者-2',
        },
      ]);
      // mentions 精确命中（前缀边界不误扩），但多 @ 触发已下线 → 不派发
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('多 @ 多人 → mentions 全部落库但零派发（本次变更核心契约）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_dev',
          agentId: 'a_developer',
          alias: '开发者-1',
          agent: { name: '开发者' },
        },
        {
          id: 'tmm_test',
          agentId: 'a_tester',
          alias: '测试-1',
          agent: { name: '测试' },
        },
        {
          id: 'tmm_arch',
          agentId: 'a_architect',
          alias: '架构师-1',
          agent: { name: '架构师' },
        },
      ]);

      await service.groupPost(ctx, {
        taskId,
        content: '@开发者-1 @测试-1 @架构师-1 请开发修复，测试待命',
        selfInstanceId: senderInstanceId,
      });

      const mentions = prisma.message.create.mock.calls[0][0].data.mentions;
      expect(mentions).toHaveLength(3);
      expect(mentions.map((m: { instanceId: string }) => m.instanceId)).toEqual(
        ['tmm_dev', 'tmm_test', 'tmm_arch'],
      );
      // 关键：即便「测试待命」写在文案里，平台也不得唤醒任何被 @ 者
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('多 @ 触发下线后：连发同对消息也不产生任何派发（消息照常落库广播+返回成功）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_pm',
          agentId: 'a_project_manager',
          alias: '鲍勃',
          agent: { name: '项目经理' },
        },
      ]);
      const throttle = (service as any).mentionThrottle;
      for (let i = 0; i < 3; i++) {
        throttle.shouldDispatch({
          taskId,
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_pm',
          now: Date.now(),
        });
      }

      const result = await service.groupPost(ctx, {
        taskId,
        content: '@鲍勃 请审核本次方案',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).toHaveBeenCalled();
      expect(realtime.broadcast).toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(result).toEqual({
        messageId: 'm_0000000100',
        channelId,
        attachment: null,
      });
    });

    it('agent 内容含 @all → 同样不触发（消息照常发布，@ 一律仅通知）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.teamMember.findMany.mockResolvedValue([
        {
          id: 'tmm_pm',
          agentId: 'a_project_manager',
          alias: '鲍勃',
          agent: { name: '项目经理' },
        },
      ]);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '@鲍勃 @all 请大家看一下',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).toHaveBeenCalled();
      expect(realtime.broadcast).toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(result).toEqual({
        messageId: 'm_0000000100',
        channelId,
        attachment: null,
      });
    });

    it('is_0000000028：内存活跃集合未命中但 DB 有绑定会话 → 放行（修复间歇性误拒合法成员）', async () => {
      // 模拟并发/超时导致的内存集合陈旧：isAgentExecuting 返回不含调用方的集合
      workerDispatcher.isAgentExecuting.mockReturnValue(
        new Set(['tmm_other_instance']),
      );
      // DB 会话存在（该 worker 绑定 selfInstanceId）
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '结论',
        selfInstanceId: senderInstanceId,
      });

      // 不抛「不在活跃实例集合」，DB 会话兜底放行
      expect(result.messageId).toBe('m_0000000100');
      expect(prisma.session.findFirst).toHaveBeenCalled();
    });

    it('is_0000000028：内存活跃集合未命中且 DB 无绑定会话 → 拒绝（真冒充仍拦截）', async () => {
      workerDispatcher.isAgentExecuting.mockReturnValue(
        new Set(['tmm_other_instance']),
      );
      // DB 无该 worker 绑定 selfInstanceId 的会话
      prisma.session.findFirst.mockResolvedValue(null);
      prisma.teamMember.findFirst.mockResolvedValue(null);
      prisma.session.findMany.mockResolvedValue([]);

      await expectCode(
        service.groupPost(ctx, {
          taskId,
          content: '冒名',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
    });

    it('fileRef 命中该任务已归档产出物 → 挂附件三字段', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([
        // 2026-11-20：带上 artifactId，让消息附件能直接跳完整文档站
        { contentRef: '/uploads/report.pdf', artifactId: 'art_1' },
      ]);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '见附件',
        fileRef: '/uploads/report.pdf',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.artifactVersion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { artifact: { taskId }, filePath: { not: null } },
        }),
      );
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          attachmentUrl: '/uploads/report.pdf',
          attachmentName: 'report.pdf',
          attachmentType: 'pdf',
        }),
      });
      expect(result.attachment).toEqual({
        artifactId: 'art_1',
        taskId: 't_0000000001',
        attachmentUrl: '/uploads/report.pdf',
        attachmentName: 'report.pdf',
        attachmentType: 'pdf',
      });
    });

    it('fileRef 未命中归档产出物 → 不带附件（不报错）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      // worker 查询默认未命中（jest.fn() → undefined）→ FR-41 拉取降级不带附件
      prisma.worker.findUnique.mockResolvedValue(null);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '无附件',
        fileRef: 'missing.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(workerClient.fetchFile).not.toHaveBeenCalled();
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.not.objectContaining({
          attachmentUrl: expect.anything(),
        }),
      });
      expect(result.attachment).toBeNull();
    });

    it('FR-41：未命中归档 → 从 worker 拉取成功 → 落盘 uploads + 挂附件 + 写 artifactVersion 归档', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      // 归档在 message.create 之前执行（resolveAttachment 先于落库），按前缀区分 id 不依赖调用顺序
      idGen.nextId.mockImplementation(async (prefix: string) => {
        if (prefix === 'm') return 'm_0000000100';
        if (prefix === 'art') return 'art_1';
        return 'artv_1';
      });
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([]); // 归档表未命中
      prisma.worker.findUnique.mockResolvedValue({
        capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
      });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('文件内容 bytes'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_1',
        version: 1,
        status: 'created',
      });

      const result = await service.groupPost(ctx, {
        taskId,
        content: '见附件',
        fileRef: '/tmp/opencode/test_file.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.worker.findUnique).toHaveBeenCalledWith({
        where: { id: workerId },
        select: { capabilities: true },
      });
      expect(workerClient.fetchFile).toHaveBeenCalledWith(
        {
          id: workerId,
          capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
        },
        '/tmp/opencode/test_file.txt',
      );
      // 附件三字段：attachmentUrl 为落盘 URL（UUID 文件名，前缀断言）、name/ext 派生自 fileRef
      expect(result.attachment).toMatchObject({
        attachmentUrl: expect.stringMatching(/^\/uploads\//),
        attachmentName: 'test_file.txt',
        attachmentType: 'txt',
      });
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          attachmentUrl: expect.stringMatching(/^\/uploads\//),
          attachmentName: 'test_file.txt',
          attachmentType: 'txt',
        }),
      });
      // 归档公共化：转调 ArtifactsService.archiveFile（fileRef=fileRef 原文、storedUrl=落盘 URL、storedName=派生名）
      expect(artifactsService.archiveFile).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({
          fileRef: '/tmp/opencode/test_file.txt',
          storedUrl: expect.stringMatching(/^\/uploads\//),
          storedName: 'test_file.txt',
          sha256: expect.any(String),
        }),
      );
    });

    it('FR-41：未命中归档 → 同 sha256 已归档 → 跳过重复写入（附件照常挂载）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('重复内容'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_existing',
        version: 1,
        status: 'duplicate',
      });

      const result = await service.groupPost(ctx, {
        taskId,
        content: '见附件',
        fileRef: '/tmp/opencode/dup.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.archiveFile).toHaveBeenCalled();
      expect(result.attachment).toMatchObject({
        attachmentUrl: expect.stringMatching(/^\/uploads\//),
        attachmentName: 'dup.txt',
        attachmentType: 'txt',
      });
    });

    it('FR-41：未命中归档 → worker 拉取失败（fetchFile 抛错）→ 不带附件（不报错）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockRejectedValue(
        new Error('worker 不可用：file fetch HTTP 404'),
      );

      const result = await service.groupPost(ctx, {
        taskId,
        content: '无附件',
        fileRef: '/tmp/opencode/missing.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).toHaveBeenCalledWith({
        data: expect.not.objectContaining({
          attachmentUrl: expect.anything(),
        }),
      });
      expect(result.attachment).toBeNull();
    });

    it('FR-41：未命中归档 → worker 不存在 → 不带附件（不报错，不调用 fetchFile）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      idGen.nextId.mockResolvedValue('m_0000000100');
      prisma.message.create.mockResolvedValue(createdMessage);
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue(null);

      const result = await service.groupPost(ctx, {
        taskId,
        content: '无附件',
        fileRef: '/tmp/opencode/x.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(workerClient.fetchFile).not.toHaveBeenCalled();
      expect(result.attachment).toBeNull();
    });

    it('任务无群聊频道 → 404 PLATFORM_MCP_CHANNEL_NOT_FOUND', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue(null);
      await expectCode(
        service.groupPost(ctx, {
          taskId,
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
      );
    });

    describe('内容幂等（MCP 超时重发去重：同发送者同频道同文窗口内复用既有行）', () => {
      it('窗口内同内容重发 → 回既有 messageId，零新行零广播（-32001 重发命中）', async () => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        prisma.teamMember.findUnique.mockResolvedValue({
          agentId: senderAgentId,
        } as any);
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000099',
            content: { text: '结论：已完成', parts: [] },
          },
        ]);

        const result = await service.groupPost(ctx, {
          taskId,
          content: '结论：已完成',
          selfInstanceId: senderInstanceId,
        });

        expect(prisma.message.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              channelId,
              senderInstanceId,
            }),
            take: 20,
          }),
        );
        expect(result).toEqual({
          messageId: 'm_0000000099',
          channelId,
          attachment: null,
        });
        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(realtime.broadcast).not.toHaveBeenCalled();
      });

      it('空白差异归一化后相同 → 同样命中（sha1 比对前已归一化）', async () => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        prisma.teamMember.findUnique.mockResolvedValue({
          agentId: senderAgentId,
        } as any);
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000099',
            content: { text: '结论：已完成', parts: [] },
          },
        ]);

        const result = await service.groupPost(ctx, {
          taskId,
          content: '  结论：已完成\n',
          selfInstanceId: senderInstanceId,
        });

        expect(result.messageId).toBe('m_0000000099');
        expect(prisma.message.create).not.toHaveBeenCalled();
      });

      it('正文不同 → 不 collapsed，正常落库广播', async () => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        prisma.teamMember.findUnique.mockResolvedValue({
          agentId: senderAgentId,
        } as any);
        idGen.nextId.mockResolvedValue('m_0000000100');
        prisma.message.create.mockResolvedValue(createdMessage);
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000099',
            content: { text: '结论：进行中', parts: [] },
          },
        ]);

        const result = await service.groupPost(ctx, {
          taskId,
          content: '结论：已完成',
          selfInstanceId: senderInstanceId,
        });

        expect(result.messageId).toBe('m_0000000100');
        expect(prisma.message.create).toHaveBeenCalled();
        expect(realtime.broadcast).toHaveBeenCalled();
      });

      it('探针读错 → fail-open 继续落库（永不因探针失败阻断）', async () => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        prisma.teamMember.findUnique.mockResolvedValue({
          agentId: senderAgentId,
        } as any);
        idGen.nextId.mockResolvedValue('m_0000000100');
        prisma.message.create.mockResolvedValue(createdMessage);
        prisma.message.findMany.mockRejectedValue(new Error('db down'));

        const result = await service.groupPost(ctx, {
          taskId,
          content: '结论：已完成',
          selfInstanceId: senderInstanceId,
        });

        expect(result.messageId).toBe('m_0000000100');
        expect(prisma.message.create).toHaveBeenCalled();
      });
    });
  });

  describe('notify_agent', () => {
    const createdMessage = {
      id: 'm_0000000200',
      channelId,
      senderType: SENDER_TYPE.agent,
      senderId: 'a_sender',
      senderInstanceId: 'tmm_sender',
      content: { text: '@测试 请查看这个文件', parts: [] },
      mentions: [
        {
          type: 'agent',
          instanceId: 'tmm_tester',
          agentId: 'a_tester',
          name: '测试',
        },
      ],
      attachmentUrl: null,
      attachmentName: null,
      attachmentType: null,
      status: MESSAGE_STATUS.sent,
      createdAt: new Date('2026-08-07T00:00:00Z'),
    };

    /**
     * teamMember 分流：目标成员 tmm_tester → a_tester/别名 测试（@ 目标、mentions
     * 归属依据）；发送者成员 tmm_sender → a_sender（senderId/senderInstanceId 落库归属依据）。
     * 主 Agent 路由门：缺省调用方即主成员（既有成功路径断言语义不变）。
     */
    const mockTeamMemberRows = () => {
      prisma.teamMember.findFirst.mockImplementation(
        (args: { where: { id?: string } }) => {
          if (args.where.id === 'tmm_tester') {
            return Promise.resolve({
              agentId: 'a_tester',
              alias: null,
              agent: { id: 'a_tester', name: '测试' },
            });
          }
          if (args.where.id === senderInstanceId) {
            return Promise.resolve({
              agentId: 'a_sender',
              alias: null,
              agent: { id: 'a_sender', name: '发送者' },
            });
          }
          return Promise.resolve(null);
        },
      );
      prisma.teamMember.findUnique.mockImplementation(
        (args: { where: { id?: string } }) => {
          if (args.where.id === senderInstanceId) {
            return Promise.resolve({ agentId: 'a_sender' });
          }
          return Promise.resolve(null);
        },
      );
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: senderInstanceId,
        currentTaskId: taskId,
      });
      prisma.task.findUnique.mockResolvedValue({
        teamId: 'tm_1',
        status: 'in_progress',
      });
    };

    it('落库 agent 消息（sender=发送者：senderId=发送者 agent id、senderInstanceId=selfInstanceId、mentions 含目标实例）+ 广播 + 触发目标实例 dispatch + 返回结构', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      expect(idGen.nextId).toHaveBeenCalledWith('m');
      expect(prisma.message.create).toHaveBeenCalledWith({
        data: {
          id: 'm_0000000200',
          channelId,
          senderType: SENDER_TYPE.agent,
          senderId: 'a_sender',
          senderInstanceId: 'tmm_sender',
          content: { text: '@测试 请查看这个文件', parts: [] },
          mentions: [
            {
              type: 'agent',
              instanceId: 'tmm_tester',
              agentId: 'a_tester',
              name: '测试',
            },
          ],
          status: MESSAGE_STATUS.sent,
        },
      });
      expect(realtime.broadcast).toHaveBeenCalledWith(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        expect.objectContaining({
          message: expect.objectContaining({ id: 'm_0000000200' }),
        }),
        { type: 'channel', id: channelId },
      );
      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith({
        taskId,
        channelId,
        text: '@测试 请查看这个文件',
        targetInstanceId: 'tmm_tester',
        kind: 'execution',
      });
      expect(result).toEqual({
        messageId: 'm_0000000200',
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
        claimed: true,
        sessionStatus: 'running',
      });
    });

    it('存量无 memberId 的精确私聊也镜像，且派发失败不丢失主 Agent 消息', async () => {
      allowWorker();
      mockTeamMemberRows();
      prisma.teamMember.findUnique.mockImplementation(
        (args: { where: { id?: string } }) => {
          if (args.where.id === 'tmm_tester') {
            return Promise.resolve({ memberId: null, teamId: 'tm_1' });
          }
          if (args.where.id === senderInstanceId) {
            return Promise.resolve({ agentId: 'a_sender' });
          }
          return Promise.resolve(null);
        },
      );
      prisma.chatChannel.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where?.teamMemberId === 'tmm_tester'
            ? { id: 'c_dm_legacy' }
            : { id: channelId },
        ),
      );
      idGen.nextId
        .mockResolvedValueOnce('m_0000000200')
        .mockResolvedValueOnce('m_0000000201');
      prisma.message.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ ...createdMessage, ...data }),
      );
      workerDispatcher.dispatchAgentMention.mockRejectedValue(
        new Error('dispatch down'),
      );

      await expect(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        }),
      ).rejects.toThrow('dispatch down');

      expect(prisma.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            id: 'm_0000000201',
            channelId: 'c_dm_legacy',
            senderType: SENDER_TYPE.agent,
            senderId: 'a_sender',
            senderInstanceId: 'tmm_sender',
            content: { text: '请查看这个文件', parts: [] },
          }),
        }),
      );
      expect(prisma.message.create.mock.invocationCallOrder[1]).toBeLessThan(
        workerDispatcher.dispatchAgentMention.mock.invocationCallOrder[0],
      );
    });

    it('团队维度（teamId、无任务）→ 落库广播后经团队路径触发目标成员 + 返回 triggered:true', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: senderInstanceId,
      });
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000205');
      prisma.message.create.mockResolvedValue({
        ...createdMessage,
        id: 'm_0000000205',
      });

      const result = await service.notifyAgent(ctx, {
        teamId: 'tm_1',
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      // 团队路径不做任务维度归属查表；唯一 task 查表是主 agent 门禁的开门状态探针。
      expect(prisma.task.findUnique).toHaveBeenCalledWith({
        where: { id: taskId },
        select: { status: true },
      });
      expect(prisma.message.create).toHaveBeenCalled();
      expect(realtime.broadcast).toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith({
        teamId: 'tm_1',
        channelId,
        text: '@测试 请查看这个文件',
        targetInstanceId: 'tmm_tester',
        kind: 'execution',
      });
      expect(result).toEqual({
        messageId: 'm_0000000205',
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
        claimed: true,
        sessionStatus: 'running',
      });
    });

    it('归属校验失败 → 403 PLATFORM_MCP_FORBIDDEN（不落库不触发）', async () => {
      denyWorker();
      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('任务无群聊频道 → 404 PLATFORM_MCP_CHANNEL_NOT_FOUND', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue(null);
      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.CHANNEL_NOT_FOUND,
      );
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('目标实例无会话 → dispatchAgentMention 抛错向上传播（模型可见，消息已落库广播）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);
      workerDispatcher.dispatchAgentMention.mockRejectedValue(
        new Error('实例 tmm_tester 无会话（任务 t_0000000001）'),
      );

      await expect(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
      ).rejects.toThrow(/tmm_tester 无会话/);
      // 落库 + 广播已执行（先落库后触发）
      expect(prisma.message.create).toHaveBeenCalled();
      expect(realtime.broadcast).toHaveBeenCalled();
    });

    it('目标实例不存在或不在任务团队 → 404（不落库不触发）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.teamMember.findFirst.mockResolvedValue(null);
      idGen.nextId.mockResolvedValue('m_0000000200');

      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_missing',
          content: 'x',
          selfInstanceId: senderInstanceId,
        }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('@ storm 熔断：配额耗尽后不触发不落库（messageId:null + 请勿重发 hint）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);
      const throttle = (service as any).mentionThrottle;
      for (let i = 0; i < 3; i++) {
        throttle.shouldDispatch({
          taskId,
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_tester',
          now: Date.now(),
        });
      }

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.broadcast).not.toHaveBeenCalled();
      expect(prisma.message.findMany).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(result).toEqual({
        messageId: null,
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: false,
        reason: 'throttled',
        hint: expect.stringContaining('请勿重发'),
        issueBound: false,
        claimed: false,
        sessionStatus: 'running',
      });
    });

    it('内部 wake 免节流：配额耗尽后 kind=wake 仍触发（不咨询不记账，零丢失）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);
      const throttle = (service as any).mentionThrottle;
      for (let i = 0; i < 3; i++) {
        throttle.shouldDispatch({
          taskId,
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_tester',
          now: Date.now(),
        });
      }

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '回执摘要：你派发的 1 项已有回音',
        selfInstanceId: senderInstanceId,
        kind: 'wake',
      });

      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith(
        expect.objectContaining({
          targetInstanceId: 'tmm_tester',
          kind: 'wake',
        }),
      );
      expect(result).toEqual({
        messageId: 'm_0000000200',
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
        claimed: true,
        sessionStatus: 'running',
      });
    });

    it('团队维度被节流 → 不发布不触发，返回 triggered:false + reason + messageId:null', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: senderInstanceId,
      });
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000210');
      prisma.message.create.mockResolvedValue({
        ...createdMessage,
        id: 'm_0000000210',
      });
      const throttle = (service as any).mentionThrottle;
      for (let i = 0; i < 3; i++) {
        throttle.shouldDispatch({
          taskId: 'team:tm_1',
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_tester',
          now: Date.now(),
        });
      }

      const result = await service.notifyAgent(ctx, {
        teamId: 'tm_1',
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.broadcast).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(result).toEqual({
        messageId: null,
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: false,
        reason: 'throttled',
        hint: expect.stringContaining('请勿重发'),
        issueBound: false,
        claimed: false,
        sessionStatus: 'running',
      });
    });

    it('@all 内容不 fan-out：notify_agent 仅触发显式单目标', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件 @all 顺带周知',
        selfInstanceId: senderInstanceId,
      });

      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledTimes(1);
      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith(
        expect.objectContaining({ targetInstanceId: 'tmm_tester' }),
      );
      expect(result).toEqual({
        messageId: 'm_0000000200',
        channelId,
        targetInstanceId: 'tmm_tester',
        triggered: true,
        reason: 'ok',
        issueBound: false,
        claimed: true,
        sessionStatus: 'running',
      });
    });

    it('契约：成功返回 triggered:true + reason:ok 成对 + issueId 缺省 → issueBound:false（hint，不硬拦）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      expect(result.triggered).toBe(true);
      expect(result.reason).toBe('ok');
      expect(result).toEqual(
        expect.objectContaining({
          issueBound: false,
          messageId: 'm_0000000200',
        }),
      );
    });

    it('契约：透传 issueId → dispatchAgentMention 收到 issueId + 返回 issueBound:true', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);
      const args = {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
        issueId: 'is_0000000001',
      };

      const result = await service.notifyAgent(ctx, args);

      expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith(
        expect.objectContaining({
          targetInstanceId: 'tmm_tester',
          issueId: 'is_0000000001',
        }),
      );
      expect(result).toEqual(
        expect.objectContaining({
          triggered: true,
          reason: 'ok',
          issueBound: true,
        }),
      );
    });

    it('契约：节流返回 triggered:false + reason:throttled + messageId:null 成对（pair_limit/task_budget 统一收敛，不再透出内部节流键）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      mockTeamMemberRows();
      idGen.nextId.mockResolvedValue('m_0000000200');
      prisma.message.create.mockResolvedValue(createdMessage);
      const throttle = (service as any).mentionThrottle;
      for (let i = 0; i < 3; i++) {
        throttle.shouldDispatch({
          taskId,
          fromInstanceId: senderInstanceId,
          toInstanceId: 'tmm_tester',
          now: Date.now(),
        });
      }

      const result = await service.notifyAgent(ctx, {
        taskId,
        targetInstanceId: 'tmm_tester',
        content: '请查看这个文件',
        selfInstanceId: senderInstanceId,
      });

      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.broadcast).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({
          triggered: false,
          reason: 'throttled',
          messageId: null,
        }),
      );
      expect(result).toEqual(expect.objectContaining({ issueBound: false }));
    });

    describe('主 Agent 路由门（落库前硬拦）', () => {
      const notifyOk = () =>
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

      beforeEach(() => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        mockTeamMemberRows();
        idGen.nextId.mockResolvedValue('m_0000000200');
        prisma.message.create.mockResolvedValue(createdMessage);
      });

      it('主成员→普通成员放行（triggered:true，消息落库）', async () => {
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: senderInstanceId,
        });

        const result = await notifyOk();

        expect(prisma.message.create).toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalledWith(
          expect.objectContaining({ targetInstanceId: 'tmm_tester' }),
        );
        expect(result).toEqual(
          expect.objectContaining({ triggered: true, reason: 'ok' }),
        );
      });

      it('普通成员→主成员放行路由门但 join 抑制（缺省 answer：消息落库，不开执行 turn，triggered:false+join-pending）', async () => {
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_tester',
        });

        const result = await notifyOk();

        expect(prisma.message.create).toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
        expect(result).toEqual(
          expect.objectContaining({ triggered: false, reason: 'join-pending' }),
        );
      });

      it('普通成员→普通成员 403 PLATFORM_MCP_NOTIFY_ROUTING_VIOLATION（不落库不广播不触发）', async () => {
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_main',
        });

        await expectCode(
          notifyOk(),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
        );
        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(realtime.broadcast).not.toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      });

      it('self-notify 403（不落库不触发）', async () => {
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_main',
        });

        await expectCode(
          service.notifyAgent(ctx, {
            taskId,
            targetInstanceId: senderInstanceId,
            content: '自言自语',
            selfInstanceId: senderInstanceId,
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
        );
        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      });

      it('团队未绑定主成员 → fail-open 放行 + warn（残留缺口可观测）', async () => {
        prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
        const warnSpy = jest
          .spyOn(
            (service as unknown as { logger: { warn: jest.Mock } }).logger,
            'warn',
          )
          .mockImplementation((() => undefined) as unknown as jest.Mock);

        const result = await notifyOk();

        expect(result).toEqual(
          expect.objectContaining({ triggered: true, reason: 'ok' }),
        );
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('未绑定主成员'),
        );
        warnSpy.mockRestore();
      });
    });

    describe('内容幂等（同对同文窗口内复用既有行，不新建行）', () => {
      beforeEach(() => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        mockTeamMemberRows();
        idGen.nextId.mockResolvedValue('m_0000000200');
        prisma.message.create.mockResolvedValue(createdMessage);
      });

      it('窗口内重复发送 → reason=dedup + 回既有 messageId，零新行零触发', async () => {
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000199',
            content: { text: '@测试 请查看这个文件', parts: [] },
          },
        ]);

        const result = await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        expect(prisma.message.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              channelId,
              senderInstanceId,
            }),
            take: 20,
          }),
        );
        expect(result).toEqual({
          messageId: 'm_0000000199',
          channelId,
          targetInstanceId: 'tmm_tester',
          triggered: false,
          reason: 'dedup',
          hint: expect.stringContaining('请勿重发'),
          issueBound: false,
          claimed: false,
          sessionStatus: 'running',
        });
        expect(prisma.message.create).not.toHaveBeenCalled();
        expect(realtime.broadcast).not.toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
      });

      it('首尾空白差异归一化后相同 → 同样命中（trim 后比对）', async () => {
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000199',
            content: { text: '@测试 请查看这个文件', parts: [] },
          },
        ]);

        const result = await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '  请查看这个文件 ',
          selfInstanceId: senderInstanceId,
        });

        expect(result.reason).toBe('dedup');
        expect(result.messageId).toBe('m_0000000199');
        expect(prisma.message.create).not.toHaveBeenCalled();
      });

      it('正文不同 → 不 collapsed，正常落库触发', async () => {
        prisma.message.findMany.mockResolvedValue([
          {
            id: 'm_0000000199',
            content: { text: '@测试 请查看那个文件', parts: [] },
          },
        ]);

        const result = await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        expect(result).toEqual(
          expect.objectContaining({
            messageId: 'm_0000000200',
            triggered: true,
            reason: 'ok',
          }),
        );
        expect(prisma.message.create).toHaveBeenCalled();
        expect(workerDispatcher.dispatchAgentMention).toHaveBeenCalled();
      });

      it('窗口谓词：探针只查 channel/发送者/60s 内行（stale 行由查询谓词排除）', async () => {
        prisma.message.findMany.mockResolvedValue([]);

        await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        const args = prisma.message.findMany.mock.calls[0][0];
        expect(args.where.channelId).toBe(channelId);
        expect(args.where.senderInstanceId).toBe(senderInstanceId);
        const gte = args.where.createdAt.gte as Date;
        const ageMs = Date.now() - gte.getTime();
        expect(ageMs).toBeGreaterThanOrEqual(59_000);
        expect(ageMs).toBeLessThanOrEqual(61_000);
      });

      it('探针读错 → fail-open 继续派发（永不因探针失败阻断）', async () => {
        prisma.message.findMany.mockRejectedValue(new Error('db down'));

        const result = await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        expect(result).toEqual(
          expect.objectContaining({ triggered: true, reason: 'ok' }),
        );
        expect(prisma.message.create).toHaveBeenCalled();
      });
    });

    describe('目标 mention 前缀（已带不再补，不双 @）', () => {
      beforeEach(() => {
        allowWorker();
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
        mockTeamMemberRows();
        idGen.nextId.mockResolvedValue('m_0000000200');
        prisma.message.create.mockResolvedValue(createdMessage);
        prisma.message.findMany.mockResolvedValue([]);
      });

      it('内容已以 @目标 开头 → 原样落库，不双前缀，mentions 仍单条', async () => {
        const result = await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '@测试 请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        expect(result.triggered).toBe(true);
        const data = prisma.message.create.mock.calls[0][0].data;
        expect(data.content).toEqual({
          text: '@测试 请查看这个文件',
          parts: [],
        });
        expect(data.mentions).toHaveLength(1);
      });

      it('内容以 @目标+标点开头 → 同样视为已带（如 @测试，请看）', async () => {
        await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '@测试，请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        const data = prisma.message.create.mock.calls[0][0].data;
        expect(data.content).toEqual({
          text: '@测试，请查看这个文件',
          parts: [],
        });
      });

      it('内容未带 mention → 补前缀（原行为不变）', async () => {
        await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        const data = prisma.message.create.mock.calls[0][0].data;
        expect(data.content).toEqual({
          text: '@测试 请查看这个文件',
          parts: [],
        });
      });

      it('@目标-2 之于目标 测试 → token 不等仍补前缀（宁可显示重复，不可指派错人）', async () => {
        await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '@测试-2 请查看这个文件',
          selfInstanceId: senderInstanceId,
        });

        const data = prisma.message.create.mock.calls[0][0].data;
        expect(data.content).toEqual({
          text: '@测试 @测试-2 请查看这个文件',
          parts: [],
        });
        expect(data.mentions).toHaveLength(1);
        expect(data.mentions[0].instanceId).toBe('tmm_tester');
      });

      it('中间 mention 不动：只判定开头（@目标 在文中不触发剥离）', async () => {
        await service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '同步一下 @测试 的结论请查收',
          selfInstanceId: senderInstanceId,
        });

        const data = prisma.message.create.mock.calls[0][0].data;
        expect(data.content).toEqual({
          text: '@测试 同步一下 @测试 的结论请查收',
          parts: [],
        });
      });
    });
  });

  describe('read_file', () => {
    let fsReadSpy: jest.SpyInstance;

    beforeEach(() => {
      // 归档路径经 FileStorageService.readUploadedFile → fsp.readFile（与 uploads.service
      // 的 `import { promises as fsp } from 'fs'` 同模块对象，spy 生效）。
      fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from(''));
    });

    afterEach(() => {
      fsReadSpy.mockRestore();
    });

    it('归档命中（filePath 归一化匹配）→ 从 uploads 读内容 → source=archive，不触达 worker', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/abc-uuid.txt',
          filePath: '/tmp/opencode/x.txt',
        },
      ]);
      fsReadSpy.mockResolvedValue(Buffer.from('归档内容'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/tmp/opencode/x.txt',
      });

      expect(prisma.artifactVersion.findMany).toHaveBeenCalledWith({
        where: { artifact: { taskId }, filePath: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { contentRef: true, filePath: true },
      });
      expect(fsReadSpy).toHaveBeenCalled();
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
      expect(result).toEqual({
        content: '归档内容',
        fileName: 'x.txt',
        fileRef: '/tmp/opencode/x.txt',
        source: 'archive',
      });
    });

    it('fileRef 传 /uploads/ 形式也能命中（归一化相等）', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/abc-uuid.txt',
          filePath: '/tmp/opencode/x.txt',
        },
      ]);
      fsReadSpy.mockResolvedValue(Buffer.from('内容'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/uploads/x.txt',
      });

      expect(result).toMatchObject({ content: '内容', source: 'archive' });
    });

    it('归档未命中 → 从调用方 worker 拉取 → source=worker', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({
        capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
      });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('worker 内容'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/tmp/opencode/y.txt',
      });

      expect(prisma.worker.findUnique).toHaveBeenCalledWith({
        where: { id: workerId },
        select: { capabilities: true },
      });
      expect(workerClient.fetchFile).toHaveBeenCalledWith(
        {
          id: workerId,
          capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
        },
        '/tmp/opencode/y.txt',
      );
      expect(result).toEqual({
        content: 'worker 内容',
        fileName: 'y.txt',
        fileRef: '/tmp/opencode/y.txt',
        source: 'worker',
      });
    });

    it('is_0000000018：/uploads/* 未归档（任务背景文档经 POST /uploads 上传）→ server 上传目录直读，不触达 worker', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      fsReadSpy.mockResolvedValue(Buffer.from('背景文档内容'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/uploads/8054d908-85d3-45e5-8d96-3bc1a4b8a092.md',
      });

      // 直接走 readFromArchive（readUploadedFile → fsp.readFile），不再 worker 拉取
      expect(fsReadSpy).toHaveBeenCalled();
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
      expect(prisma.worker.findUnique).not.toHaveBeenCalled();
      expect(result).toEqual({
        content: '背景文档内容',
        fileName: '8054d908-85d3-45e5-8d96-3bc1a4b8a092.md',
        fileRef: '/uploads/8054d908-85d3-45e5-8d96-3bc1a4b8a092.md',
        source: 'archive',
      });
    });

    it('归档未命中且 worker 不存在 → 404 PLATFORM_MCP_FILE_NOT_FOUND（不调用 fetchFile）', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue(null);

      await expectCode(
        service.readFile(ctx, { taskId, fileRef: '/tmp/opencode/z.txt' }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
      );
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
    });

    it('归档未命中且 worker 拉取失败 → 上抛 WorkerUnavailableException（读取失败必须让调用方知道）', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockRejectedValue(
        new WorkerUnavailableException(workerId, 'file fetch HTTP 404'),
      );

      await expect(
        service.readFile(ctx, { taskId, fileRef: '/tmp/opencode/missing.txt' }),
      ).rejects.toBeInstanceOf(WorkerUnavailableException);
    });

    it('归档记录命中但磁盘缺失 → 404 PLATFORM_MCP_FILE_NOT_FOUND', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/ghost.txt',
          filePath: '/tmp/opencode/ghost.txt',
        },
      ]);
      fsReadSpy.mockRejectedValue(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      await expectCode(
        service.readFile(ctx, { taskId, fileRef: '/tmp/opencode/ghost.txt' }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
      );
    });

    it('maxBytes 截断 → truncated=true + content 仅前 N 字节', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/abc-uuid.txt',
          filePath: '/tmp/opencode/long.txt',
        },
      ]);
      fsReadSpy.mockResolvedValue(Buffer.from('1234567890'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/tmp/opencode/long.txt',
        maxBytes: 5,
      });

      expect(result).toMatchObject({
        content: '12345',
        truncated: true,
        source: 'archive',
      });
    });

    it('缺省 maxBytes（256KB）→ 小文件不截断（无 truncated 标记）', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/abc-uuid.txt',
          filePath: '/tmp/opencode/small.txt',
        },
      ]);
      fsReadSpy.mockResolvedValue(Buffer.from('小文件内容'));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/tmp/opencode/small.txt',
      });

      expect(result.content).toBe('小文件内容');
      expect(result.truncated).toBeUndefined();
    });

    it('二进制（非法 utf8 字节）→ content 回退 base64 前缀标记', async () => {
      allowWorker();
      prisma.artifactVersion.findMany.mockResolvedValue([
        {
          contentRef: '/uploads/abc-uuid.bin',
          filePath: '/tmp/opencode/data.bin',
        },
      ]);
      fsReadSpy.mockResolvedValue(Buffer.from([0xff, 0xfe, 0x00, 0x01]));

      const result = await service.readFile(ctx, {
        taskId,
        fileRef: '/tmp/opencode/data.bin',
      });

      expect(result.content).toMatch(/^base64:/);
    });

    it('缺 workerId → 403 PLATFORM_MCP_MISSING_WORKER_ID（复用 assertWorkerTask）', async () => {
      await expectCode(
        service.readFile({ workerId: '' }, { taskId, fileRef: 'x.txt' }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.MISSING_WORKER_ID,
      );
    });

    it('worker 无该任务 Session → 403 PLATFORM_MCP_FORBIDDEN（防跨任务）', async () => {
      denyWorker();
      await expectCode(
        service.readFile(ctx, { taskId, fileRef: 'x.txt' }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
    });
  });

  describe('submit_artifact', () => {
    it('text：调 ArtifactsService.append 落库 → 返回 {artifactId, version, status: created}', async () => {
      allowWorker();
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 1 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        {
          taskId,
          type: 'text',
          title: '实现说明',
          content: '已完成',
        },
        { authorAgentId: null },
      );
      expect(result).toEqual({
        artifactId: 'a_1',
        version: 1,
        status: 'created',
      });
    });

    it('text：带 category=测试用例 → append 透传 category', async () => {
      allowWorker();
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_2', currentVersion: 1 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '登录用例',
        content: '用例正文',
        category: '测试用例',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        {
          taskId,
          type: 'text',
          title: '登录用例',
          content: '用例正文',
          category: '测试用例',
        },
        { authorAgentId: null },
      );
      expect(result).toEqual({
        artifactId: 'a_2',
        version: 1,
        status: 'created',
      });
    });

    it('text：不带 category → append 不传 category 键（旧调用回归，后向兼容）', async () => {
      allowWorker();
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 1 },
      });

      await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        {
          taskId,
          type: 'text',
          title: '实现说明',
          content: '已完成',
        },
        { authorAgentId: null },
      );
    });

    it('category 非法 → 400 PLATFORM_MCP_ARTIFACT_INVALID（不触达 append）', async () => {
      allowWorker();
      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'text',
          title: 'x',
          content: 'c',
          category: '不存在的类',
          selfInstanceId: senderInstanceId,
        }),
        BadRequestException,
        PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
      );
      expect(artifactsService.append).not.toHaveBeenCalled();
    });

    it('doc/file：带 category → archiveFile 第三参数透传 category', async () => {
      allowWorker();
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('设计稿 bytes'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_2',
        version: 1,
        status: 'created',
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'file',
        title: '架构设计稿',
        fileRef: '/tmp/opencode/design.md',
        category: '设计',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.archiveFile).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({
          fileRef: '/tmp/opencode/design.md',
          title: '架构设计稿',
        }),
        '设计',
      );
      expect(result).toEqual({
        artifactId: 'art_2',
        version: 1,
        status: 'created',
      });
    });

    it('作者归属：成员行可解析 → append 收到该成员的模板 Agent id', async () => {
      allowWorker();
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: 'a_project_manager',
      });
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 1 },
      });

      await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { id: senderInstanceId },
        select: { agentId: true },
      });
      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({ title: '实现说明' }),
        { authorAgentId: 'a_project_manager' },
      );
    });

    it('作者归属：成员行缺失 → 作者为 null 且**不抛错**（缺作者不能搞失败提交）', async () => {
      allowWorker();
      prisma.teamMember.findUnique.mockResolvedValue(null);
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 1 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({ title: '实现说明' }),
        { authorAgentId: null },
      );
      expect(result).toEqual({
        artifactId: 'a_1',
        version: 1,
        status: 'created',
      });
    });

    it('作者归属：成员行查询抛错 → 降级为 null 且提交仍成功', async () => {
      allowWorker();
      prisma.teamMember.findUnique.mockRejectedValue(new Error('db down'));
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 1 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.append).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({ title: '实现说明' }),
        { authorAgentId: null },
      );
      expect(result.status).toBe('created');
    });

    it('作者归属：doc/file → archiveFile 收到同一 Agent id', async () => {
      allowWorker();
      prisma.teamMember.findUnique.mockResolvedValue({
        agentId: 'a_project_manager',
      });
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('设计稿 bytes'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_2',
        version: 1,
        status: 'created',
      });

      await service.submitArtifact(ctx, {
        taskId,
        type: 'file',
        title: '架构设计稿',
        fileRef: '/tmp/opencode/design.md',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.archiveFile).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({
          title: '架构设计稿',
          authorAgentId: 'a_project_manager',
        }),
        undefined,
      );
    });

    it('作者归属：doc/file 且成员行缺失 → archiveFile 的 authorAgentId 为 undefined（落库为 NULL）', async () => {
      allowWorker();
      prisma.teamMember.findUnique.mockResolvedValue(null);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('设计稿 bytes'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_2',
        version: 1,
        status: 'created',
      });

      await service.submitArtifact(ctx, {
        taskId,
        type: 'file',
        title: '架构设计稿',
        fileRef: '/tmp/opencode/design.md',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.archiveFile).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({
          title: '架构设计稿',
          authorAgentId: undefined,
        }),
        undefined,
      );
    });

    it('text：append 已存在同内容（duplicate）→ status 透传 duplicate', async () => {
      allowWorker();
      artifactsService.append.mockResolvedValue({
        status: 'duplicate',
        artifact: { id: 'a_1', currentVersion: 2 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(result).toEqual({
        artifactId: 'a_1',
        version: 2,
        status: 'duplicate',
      });
    });

    it('text：已有同 title 产出物 append 新版本 → status: appended', async () => {
      allowWorker();
      artifactsService.append.mockResolvedValue({
        status: 'archived',
        artifact: { id: 'a_1', currentVersion: 2 },
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'text',
        title: '实现说明',
        content: '已完成',
        selfInstanceId: senderInstanceId,
      });

      expect(result).toEqual({
        artifactId: 'a_1',
        version: 2,
        status: 'appended',
      });
    });

    it('text 缺 content → 400 PLATFORM_MCP_ARTIFACT_INVALID（不触达 append）', async () => {
      allowWorker();
      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'text',
          title: 'x',
          selfInstanceId: senderInstanceId,
        }),
        BadRequestException,
        PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
      );
      expect(artifactsService.append).not.toHaveBeenCalled();
    });

    it('doc/file 缺 fileRef → 400 PLATFORM_MCP_ARTIFACT_INVALID', async () => {
      allowWorker();
      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'doc',
          title: 'x',
          selfInstanceId: senderInstanceId,
        }),
        BadRequestException,
        PLATFORM_MCP_ERRORS.ARTIFACT_INVALID,
      );
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
    });

    it('doc/file：worker 拉取成功 → 落盘 uploads → 归档（转调 ArtifactsService.archiveFile，title 透传）', async () => {
      allowWorker();
      prisma.worker.findUnique.mockResolvedValue({
        capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
      });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('文件内容 bytes'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_1',
        version: 1,
        status: 'created',
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'doc',
        title: '需求文档',
        fileRef: '/tmp/opencode/req.md',
        selfInstanceId: senderInstanceId,
      });

      expect(prisma.worker.findUnique).toHaveBeenCalledWith({
        where: { id: workerId },
        select: { capabilities: true },
      });
      expect(workerClient.fetchFile).toHaveBeenCalledWith(
        {
          id: workerId,
          capabilities: { baseUrl: 'http://worker:46267', execPort: 4198 },
        },
        '/tmp/opencode/req.md',
      );
      // 归档公共化：fileRef=fileRef 原文、storedUrl=落盘 URL、title=工具入参；category 缺省透传 undefined（未分类）
      expect(artifactsService.archiveFile).toHaveBeenCalledWith(
        taskId,
        expect.objectContaining({
          fileRef: '/tmp/opencode/req.md',
          storedUrl: expect.stringMatching(/^\/uploads\//),
          storedName: 'req.md',
          sha256: expect.any(String),
          title: '需求文档',
        }),
        undefined,
      );
      expect(result).toEqual({
        artifactId: 'art_1',
        version: 1,
        status: 'created',
      });
    });

    it('doc/file：同 sha256 已归档 → status: duplicate（archiveFile 幂等去重透传）', async () => {
      allowWorker();
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('重复内容'));
      artifactsService.archiveFile.mockResolvedValue({
        artifactId: 'art_existing',
        version: 1,
        status: 'duplicate',
      });

      const result = await service.submitArtifact(ctx, {
        taskId,
        type: 'file',
        title: '测试文件',
        fileRef: '/tmp/opencode/dup.txt',
        selfInstanceId: senderInstanceId,
      });

      expect(artifactsService.archiveFile).toHaveBeenCalled();
      expect(result).toEqual({
        artifactId: 'art_existing',
        version: 1,
        status: 'duplicate',
      });
    });

    it('doc/file：worker 不存在 → 404 PLATFORM_MCP_FILE_NOT_FOUND（不调用 fetchFile）', async () => {
      allowWorker();
      prisma.worker.findUnique.mockResolvedValue(null);

      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'file',
          title: 'x',
          fileRef: '/tmp/opencode/x.txt',
          selfInstanceId: senderInstanceId,
        }),
        NotFoundException,
        PLATFORM_MCP_ERRORS.FILE_NOT_FOUND,
      );
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
    });

    it('doc/file：worker 拉取失败 → 上抛 WorkerUnavailableException（提交失败必须让调用方知道）', async () => {
      allowWorker();
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockRejectedValue(
        new WorkerUnavailableException(workerId, 'file fetch HTTP 404'),
      );

      await expect(
        service.submitArtifact(ctx, {
          taskId,
          type: 'doc',
          title: 'x',
          fileRef: '/tmp/opencode/missing.txt',
          selfInstanceId: senderInstanceId,
        }),
      ).rejects.toBeInstanceOf(WorkerUnavailableException);
    });

    it('归属校验失败 → 403 PLATFORM_MCP_FORBIDDEN（不触达 append/拉取）', async () => {
      denyWorker();
      await expectCode(
        service.submitArtifact(ctx, {
          taskId,
          type: 'text',
          title: 'x',
          content: 'c',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(artifactsService.append).not.toHaveBeenCalled();
    });
  });

  describe('issue_*（issue 协作工具）', () => {
    const issueDto = {
      id: 'is_0000000001',
      taskId,
      taskTitle: '测试任务',
      title: '需求 issue',
      description: null,
      status: 'open',
      tags: ['需求'],
      assigneeAgentId: null,
      assigneeAgentName: null,
      assigneeUserId: null,
      assigneeUserName: null,
      creatorAgentId: senderAgentId,
      creatorAgentName: '测试 Agent',
      creatorUserId: null,
      creatorUserName: null,
      createdAt: '2026-08-13T00:00:00.000Z',
      resolvedAt: null,
      closedAt: null,
    };

    it('issue_create：三参数归属校验通过 → 调 createByAgent（assigneeInstanceId 透传）→ 返回 issue DTO', async () => {
      allowWorker();
      issuesService.createByAgent.mockResolvedValue(issueDto);

      const out = await service.issueCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '需求 issue',
        tags: ['需求'],
        assigneeInstanceId: 'tmm_tester',
      });

      expect(issuesService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        expect.objectContaining({
          taskId,
          title: '需求 issue',
          tags: ['需求'],
          assigneeInstanceId: 'tmm_tester',
        }),
      );
      expect(out).toEqual(issueDto);
    });

    it('issue_create：归属校验失败（无会话）→ 403，不触达 createByAgent', async () => {
      denyWorker();
      await expectCode(
        service.issueCreate(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          title: 'x',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(issuesService.createByAgent).not.toHaveBeenCalled();
    });

    it('issue_list：三参数归属校验 → findAllByAgent（selfInstanceId/taskId/status 透传）', async () => {
      allowWorker();
      issuesService.findAllByAgent.mockResolvedValue([issueDto]);

      const out = await service.issueList(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        status: 'open',
      });

      expect(issuesService.findAllByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        'open',
      );
      expect(out).toEqual([issueDto]);
    });

    it('issue_get：三参数归属校验 → findOneByAgent（issueId 透传）', async () => {
      allowWorker();
      issuesService.findOneByAgent.mockResolvedValue(issueDto);

      const out = await service.issueGet(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        issueId: 'is_0000000001',
      });

      expect(issuesService.findOneByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        'is_0000000001',
      );
      expect(out).toEqual(issueDto);
    });

    it('issue_update：三参数归属校验 → updateByAgent（部分字段透传）', async () => {
      allowWorker();
      issuesService.updateByAgent.mockResolvedValue({
        ...issueDto,
        title: '改名',
      });

      const out = await service.issueUpdate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        issueId: 'is_0000000001',
        title: '改名',
      });

      expect(issuesService.updateByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        'is_0000000001',
        expect.objectContaining({ title: '改名' }),
      );
      expect(out).toMatchObject({ title: '改名' });
    });

    it('issue_transition：三参数归属校验 → transitionByAgent（action 透传）', async () => {
      allowWorker();
      issuesService.transitionByAgent.mockResolvedValue({
        ...issueDto,
        status: 'in_progress',
      });

      const out = await service.issueTransition(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        issueId: 'is_0000000001',
        action: 'start',
      });

      expect(issuesService.transitionByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        'is_0000000001',
        'start',
        undefined,
      );
      expect(out).toMatchObject({ status: 'in_progress' });
    });

    it('issue_transition：reject 携带 reason 透传（is_0000000013）', async () => {
      allowWorker();
      issuesService.transitionByAgent.mockResolvedValue({
        ...issueDto,
        status: 'rejected',
        rejectReason: '原因',
      });

      const out = await service.issueTransition(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        issueId: 'is_0000000001',
        action: 'reject',
        reason: '原因',
      });

      expect(issuesService.transitionByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        taskId,
        'is_0000000001',
        'reject',
        '原因',
      );
      expect(out).toMatchObject({ status: 'rejected', rejectReason: '原因' });
    });

    it('issue_transition：归属校验失败（selfInstanceId 冒充）→ 403，不触达 transitionByAgent', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_1',
        agentId: 'a_other',
        teamMemberId: 'tmm_other',
      });
      await expectCode(
        service.issueTransition(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          issueId: 'is_0000000001',
          action: 'start',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(issuesService.transitionByAgent).not.toHaveBeenCalled();
    });
  });

  describe('task_transition（任务状态流转，仅主 Agent）', () => {
    const taskDto = {
      id: taskId,
      title: '任务标题',
      status: 'in_progress',
    };

    it('主实例放行：三参数归属校验 → transitionByAgent（taskId/selfInstanceId/action 透传，无 reason 传 undefined）', async () => {
      allowWorker();
      tasksService.transitionByAgent.mockResolvedValue(taskDto);

      const out = await service.taskTransition(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        action: 'start',
      });

      expect(tasksService.transitionByAgent).toHaveBeenCalledWith(
        taskId,
        senderInstanceId,
        'start',
        undefined,
      );
      expect(out).toMatchObject({ status: 'in_progress' });
    });

    it('reject 带 reason：归一为 {reason} 传入 transitionByAgent', async () => {
      allowWorker();
      tasksService.transitionByAgent.mockResolvedValue(taskDto);

      await service.taskTransition(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        action: 'reject',
        reason: '测试结论缺失',
      });

      expect(tasksService.transitionByAgent).toHaveBeenCalledWith(
        taskId,
        senderInstanceId,
        'reject',
        { reason: '测试结论缺失' },
      );
    });

    it('归属校验失败（selfInstanceId 冒充）→ 403，不触达 transitionByAgent', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_1',
        agentId: 'a_other',
        teamMemberId: 'tmm_other',
      });
      await expectCode(
        service.taskTransition(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          action: 'start',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(tasksService.transitionByAgent).not.toHaveBeenCalled();
    });

    it('accept → 403 TASK_AGENT_COMPLETION_FORBIDDEN，不触达 transitionByAgent', async () => {
      await expectCode(
        service.taskTransition(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          action: 'accept',
        }),
        ForbiddenException,
        'TASK_AGENT_COMPLETION_FORBIDDEN',
      );
      expect(tasksService.transitionByAgent).not.toHaveBeenCalled();
    });

    it('archive → 403 TASK_AGENT_COMPLETION_FORBIDDEN，不触达 transitionByAgent', async () => {
      await expectCode(
        service.taskTransition(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          action: 'archive',
        }),
        ForbiddenException,
        'TASK_AGENT_COMPLETION_FORBIDDEN',
      );
      expect(tasksService.transitionByAgent).not.toHaveBeenCalled();
    });

    it('TasksService 拒绝非主实例（403 TASK_STATUS_MAIN_AGENT_ONLY）→ 异常向上传播', async () => {
      allowWorker();
      tasksService.transitionByAgent.mockRejectedValue(
        new ForbiddenException({
          code: 'TASK_STATUS_MAIN_AGENT_ONLY',
          message:
            '仅主 Agent（ta_0000000001）可流转任务状态；请知会主 Agent 调用 task_transition，或由管理员在任务管理界面操作',
        }),
      );

      await expectCode(
        service.taskTransition(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          action: 'start',
        }),
        ForbiddenException,
        'TASK_STATUS_MAIN_AGENT_ONLY',
      );
      expect(tasksService.transitionByAgent).toHaveBeenCalledWith(
        taskId,
        senderInstanceId,
        'start',
        undefined,
      );
    });
  });

  describe('memory_save / memory_list（记忆存取，memory-management Todo 2）', () => {
    const taskTeamId = 'tm_0000000001';
    const taskRow = (overrides: Record<string, unknown> = {}) => ({
      teamId: taskTeamId,
      ...overrides,
    });

    describe('memory_save', () => {
      it('Todo9 任务级记忆已删除：任务上下文 level=task → 400 MEMORY_LEVEL_INVALID（不落库）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'task' as never,
            content: '结论：改用 Prisma 事务',
            tags: ['结论'],
          }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('description 直通：模型携带 description 优先落库，否则回落 content 截断', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        idGen.nextId.mockResolvedValue('me_0000000002');
        prisma.memory.create.mockResolvedValue({
          id: 'me_0000000002',
          level: 'team',
        } as any);
        await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'team',
          content: '长内容'.repeat(100),
          description: 'token刷新踩坑',
        });
        expect(prisma.memory.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ description: 'token刷新踩坑' }),
          }),
        );
      });

      it('冒充 403：selfInstanceId 不在活跃集合且无绑定会话 → PLATFORM_MCP_FORBIDDEN，不触达 memory.create', async () => {
        denyWorker();
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('非法 level 400：zod safeParse 失败路径（controller 层 tools/call 拦截）', () => {
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'bogus',
            content: 'x',
          }).success,
        ).toBe(false);
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: '',
          }).success,
        ).toBe(false);
      });

      it('level=team 通过 zod，level=task/project 被拒（仅 team/role/global，400 前置）', () => {
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
          }).success,
        ).toBe(true);
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'role',
            content: 'x',
          }).success,
        ).toBe(true);
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'project',
            content: 'x',
          }).success,
        ).toBe(false);
        expect(
          memorySaveSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'task' as never,
            content: 'x',
          }).success,
        ).toBe(false);
      });

      it('level=global 非主 Agent 403：team.mainAgentMemberId 与 selfInstanceId 不一致 → PLATFORM_MCP_FORBIDDEN（防全局污染）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_other',
        });
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'global',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      // 2026-09-30：role 级记忆 + autoInject 开关。
      describe('level=role（角色级）', () => {
        it('roleId 从调用方成员行反查落库（不接收 roleId 入参 → 无法替别的岗位写）', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.teamMember.findFirst.mockResolvedValue({
            agentId: 'a_1',
            alias: '开发-1',
            roleId: 'ar_developer',
          });
          idGen.nextId.mockResolvedValue('me_0000000002');
          prisma.memory.create.mockResolvedValue({
            id: 'me_0000000002',
            level: 'role',
          });

          await service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'role',
            content: '本岗位专属经验',
          });

          expect(prisma.memory.create).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                level: 'role',
                teamId: taskTeamId,
                roleId: 'ar_developer',
              }),
            }),
          );
        });

        it('未绑岗位 → 400 MEMORY_INVALID（提示改用 team 级），不落库', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.teamMember.findFirst.mockResolvedValue({
            agentId: 'a_1',
            alias: '临时-1',
            roleId: null,
          });

          await expectCode(
            service.memorySave(ctx, {
              taskId,
              selfInstanceId: senderInstanceId,
              level: 'role',
              content: 'x',
            }),
            BadRequestException,
            PLATFORM_MCP_ERRORS.MEMORY_INVALID,
          );
          expect(prisma.memory.create).not.toHaveBeenCalled();
        });

        it('去重键含 roleId：同 content 在别的岗位下不判重（各自一份）', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.teamMember.findFirst.mockResolvedValue({
            agentId: 'a_1',
            alias: '开发-1',
            roleId: 'ar_developer',
          });
          prisma.memory.findFirst.mockResolvedValue(null);
          idGen.nextId.mockResolvedValue('me_0000000002');
          prisma.memory.create.mockResolvedValue({
            id: 'me_0000000002',
            level: 'role',
          });

          await service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'role',
            content: '同名经验',
          });

          expect(prisma.memory.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
              where: expect.objectContaining({
                level: 'role',
                teamId: taskTeamId,
                roleId: 'ar_developer',
              }),
            }),
          );
        });
      });

      describe('autoInject 开关（单条记忆属性）', () => {
        it('缺省落库 false（不进每轮 prompt，仅 memory_list 按需检索）', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findFirst.mockResolvedValue(null);
          idGen.nextId.mockResolvedValue('me_0000000002');
          prisma.memory.create.mockResolvedValue({
            id: 'me_0000000002',
            level: 'team',
          });

          await service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
          });

          expect(prisma.memory.create).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({ autoInject: false }),
            }),
          );
        });

        it('autoInject=true 透传落库', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findFirst.mockResolvedValue(null);
          idGen.nextId.mockResolvedValue('me_0000000002');
          prisma.memory.create.mockResolvedValue({
            id: 'me_0000000002',
            level: 'team',
          });

          await service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
            autoInject: true,
          });

          expect(prisma.memory.create).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({ autoInject: true }),
            }),
          );
        });
      });

      it('level=global 主 Agent 可写：taskId/teamId 均不落库（null）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: senderInstanceId,
        });
        idGen.nextId.mockResolvedValue('me_0000000002');
        prisma.memory.create.mockResolvedValue({
          id: 'me_0000000002',
          level: 'global',
        });

        const out = await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'global',
          content: '平台通用约定',
        });

        expect(prisma.memory.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            level: 'global',
            taskId: null,
            teamId: null,
            createdBy: senderInstanceId,
          }),
        });
        expect(out).toEqual({
          memoryId: 'me_0000000002',
          level: 'global',
          status: 'created',
        });
      });

      it('level=team 任务上下文：teamId 从 task 行反查落库，taskId 置空', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        idGen.nextId.mockResolvedValue('me_0000000003');
        prisma.memory.create.mockResolvedValue({
          id: 'me_0000000003',
          level: 'team',
        });

        const out = await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'team',
          content: '团队级经验',
        });

        expect(prisma.memory.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            level: 'team',
            taskId: null,
            teamId: taskTeamId,
          }),
        });
        expect(out).toEqual({
          memoryId: 'me_0000000003',
          level: 'team',
          status: 'created',
        });
      });

      it('level=team 但任务无团队归属 → 403（归属门先于级别校验，不落库）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow({ teamId: null }));
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('level=project 已下线 → 400 MEMORY_INVALID（不落库，防绕过 schema 直调）', async () => {
        allowWorker();
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'project' as never,
            content: 'x',
          }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('任务不存在 → 404 PLATFORM_MCP_TASK_NOT_FOUND（不落库）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(null);
        await expectCode(
          service.memorySave(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            level: 'team',
            content: 'x',
          }),
          NotFoundException,
          PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('精确去重（任务上下文）：同级同团队同 contentHash 已存在 → status=duplicate，不落库', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findFirst.mockResolvedValue({
          id: 'me_0000000007',
        } as never);

        const out = await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'team',
          content: '  团队级经验  ',
        });

        expect(prisma.memory.findFirst).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            level: 'team',
            teamId: taskTeamId,
            contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
          select: { id: true },
        });
        expect(prisma.memory.create).not.toHaveBeenCalled();
        expect(out).toEqual({
          memoryId: 'me_0000000007',
          level: 'team',
          status: 'duplicate',
        });
      });

      it('精确去重归一化：首尾空白/CRLF 差异命中同一去重键（不落库）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findFirst.mockResolvedValue({
          id: 'me_0000000008',
        } as never);

        const out = await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'team',
          content: '团队级经验\r\n',
        });

        expect(prisma.memory.create).not.toHaveBeenCalled();
        expect(out.status).toBe('duplicate');
        expect(out.memoryId).toBe('me_0000000008');
      });

      it('精确去重（团队上下文）：global 级按 teamId=null 命中 → duplicate', async () => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: 'tmm_1',
        });
        prisma.team.findUnique.mockResolvedValue({
          id: 'tm_1',
          name: 'T1',
          mainAgentMemberId: 'tmm_1',
        });
        prisma.memory.findFirst.mockResolvedValue({
          id: 'me_0000000009',
        } as never);

        const out = await service.memorySave(ctx, {
          teamId: 'tm_1',
          selfInstanceId: 'tmm_1',
          level: 'global',
          content: '平台通用约定',
        });

        expect(prisma.memory.findFirst).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            level: 'global',
            teamId: null,
            contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
          select: { id: true },
        });
        expect(prisma.memory.create).not.toHaveBeenCalled();
        expect(out).toEqual({
          memoryId: 'me_0000000009',
          level: 'global',
          status: 'duplicate',
        });
      });

      it('新建落库携带 contentHash（sha256 hex，去重键与正文一致）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findFirst.mockResolvedValue(null);
        idGen.nextId.mockResolvedValue('me_0000000011');
        prisma.memory.create.mockResolvedValue({
          id: 'me_0000000011',
          level: 'team',
        } as never);

        const out = await service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'team',
          content: '全新经验',
        });

        expect(prisma.memory.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        });
        expect(out.status).toBe('created');
      });
    });

    describe('memory_update（T4：按 id+团队归属鉴权更新）', () => {
      const memoryRow = (overrides: Record<string, unknown> = {}) => ({
        id: 'me_0000000001',
        level: 'team',
        taskId: null,
        teamId: taskTeamId,
        content: '旧经验',
        description: '旧摘要',
        tags: null,
        createdBy: senderInstanceId,
        deletedAt: null,
        ...overrides,
      });

      it('冒充 403：无会话归属 → PLATFORM_MCP_FORBIDDEN，不读行不更新', async () => {
        denyWorker();
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.findUnique).not.toHaveBeenCalled();
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('条目不存在 → 404 MEMORY_NOT_FOUND（不更新）', async () => {
        allowWorker();
        prisma.memory.findUnique.mockResolvedValue(null);
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_missing',
            content: 'x',
          }),
          NotFoundException,
          'MEMORY_NOT_FOUND',
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('已软删条目 → 404 MEMORY_NOT_FOUND（不更新）', async () => {
        allowWorker();
        prisma.memory.findUnique.mockResolvedValue(
          memoryRow({ deletedAt: new Date('2026-08-10T00:00:00Z') }),
        );
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            content: 'x',
          }),
          NotFoundException,
          'MEMORY_NOT_FOUND',
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('跨团队 403：行 teamId ≠ 执行任务所属团队 → PLATFORM_MCP_FORBIDDEN（不更新）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(
          memoryRow({ teamId: 'tm_other' }),
        );
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('跨团队 403（团队上下文）：行 teamId ≠ 传入 teamId → PLATFORM_MCP_FORBIDDEN', async () => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: 'tmm_1',
        });
        prisma.memory.findUnique.mockResolvedValue(
          memoryRow({ teamId: 'tm_other' }),
        );
        await expectCode(
          service.memoryUpdate(ctx, {
            teamId: 'tm_1',
            selfInstanceId: 'tmm_1',
            memoryId: 'me_0000000001',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('global 行非主成员 403：执行团队主成员 ≠ 调用方 → PLATFORM_MCP_FORBIDDEN', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(
          memoryRow({ level: 'global', teamId: null }),
        );
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: 'tmm_other',
        });
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('global 行主成员可改：更新 content 并同步重算 contentHash', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(
          memoryRow({ level: 'global', teamId: null }),
        );
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: senderInstanceId,
        });
        prisma.memory.update.mockResolvedValue({
          id: 'me_0000000001',
          level: 'global',
        } as never);

        const out = await service.memoryUpdate(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          memoryId: 'me_0000000001',
          content: '新版平台约定',
        });

        expect(prisma.memory.update).toHaveBeenCalledWith({
          where: { id: 'me_0000000001' },
          data: expect.objectContaining({
            content: '新版平台约定',
            contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        });
        expect(out).toEqual({
          memoryId: 'me_0000000001',
          level: 'global',
          status: 'updated',
        });
      });

      it('team 行同团队部分更新：仅 description 时不碰 contentHash', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(memoryRow());
        prisma.memory.update.mockResolvedValue({
          id: 'me_0000000001',
          level: 'team',
        } as never);

        const out = await service.memoryUpdate(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          memoryId: 'me_0000000001',
          description: '新摘要',
        });

        expect(prisma.memory.update).toHaveBeenCalledWith({
          where: { id: 'me_0000000001' },
          data: { description: '新摘要' },
        });
        expect(out.status).toBe('updated');
      });

      it('全空 400：content/description/tags 均缺省 → PLATFORM_MCP_MEMORY_INVALID（不更新）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(memoryRow());
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
          }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      it('空 content 400：空字串/空白 → PLATFORM_MCP_MEMORY_INVALID（不更新，防空覆盖）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(taskRow());
        prisma.memory.findUnique.mockResolvedValue(memoryRow());
        await expectCode(
          service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            content: '   ',
          }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        );
        expect(prisma.memory.update).not.toHaveBeenCalled();
      });

      describe('scope（level）变更：改范围 + 目标范围鉴权 + 去重', () => {
        const HASH = 'a'.repeat(64);

        it('team→global（主成员）：data 带 level/teamId=null/roleId=null，并按目标范围查重', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(
            memoryRow({ contentHash: HASH }),
          );
          prisma.team.findUnique.mockResolvedValue({
            mainAgentMemberId: senderInstanceId,
          });
          prisma.memory.findFirst.mockResolvedValue(null);
          prisma.memory.update.mockResolvedValue({
            id: 'me_0000000001',
            level: 'global',
          } as never);

          const out = await service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            level: 'global',
          });

          expect(prisma.memory.findFirst).toHaveBeenCalledWith({
            where: {
              id: { not: 'me_0000000001' },
              deletedAt: null,
              level: 'global',
              teamId: null,
              roleId: null,
              contentHash: HASH,
            },
            select: { id: true },
          });
          expect(prisma.memory.update).toHaveBeenCalledWith({
            where: { id: 'me_0000000001' },
            data: expect.objectContaining({
              level: 'global',
              teamId: null,
              roleId: null,
            }),
          });
          expect(out).toEqual({
            memoryId: 'me_0000000001',
            level: 'global',
            status: 'updated',
          });
        });

        it('team→global 非主成员 403：涉及 global 级仅主 Agent 可变更', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(
            memoryRow({ contentHash: HASH }),
          );
          prisma.team.findUnique.mockResolvedValue({
            mainAgentMemberId: 'tmm_other',
          });
          await expectCode(
            service.memoryUpdate(ctx, {
              taskId,
              selfInstanceId: senderInstanceId,
              memoryId: 'me_0000000001',
              level: 'global',
            }),
            ForbiddenException,
            PLATFORM_MCP_ERRORS.FORBIDDEN,
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('level=role 缺 roleId → 400 MEMORY_INVALID（不落库）', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(memoryRow());
          await expectCode(
            service.memoryUpdate(ctx, {
              taskId,
              selfInstanceId: senderInstanceId,
              memoryId: 'me_0000000001',
              level: 'role',
            }),
            BadRequestException,
            PLATFORM_MCP_ERRORS.MEMORY_INVALID,
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('team→role（团队内）：校验 AgentRole 存在后按目标 scope 落库', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(
            memoryRow({ contentHash: HASH }),
          );
          prisma.agentRole.findUnique.mockResolvedValue({ id: 'ar_dev' });
          prisma.memory.findFirst.mockResolvedValue(null);
          prisma.memory.update.mockResolvedValue({
            id: 'me_0000000001',
            level: 'role',
          } as never);

          await service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            level: 'role',
            roleId: 'ar_dev',
          });

          expect(prisma.agentRole.findUnique).toHaveBeenCalledWith({
            where: { id: 'ar_dev' },
            select: { id: true },
          });
          expect(prisma.memory.update).toHaveBeenCalledWith({
            where: { id: 'me_0000000001' },
            data: expect.objectContaining({
              level: 'role',
              teamId: taskTeamId,
              roleId: 'ar_dev',
            }),
          });
        });

        it('scope 变更撞目标范围活跃同 hash 行 → 409 MEMORY_DUPLICATE（不落库）', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(
            memoryRow({ contentHash: HASH }),
          );
          prisma.team.findUnique.mockResolvedValue({
            mainAgentMemberId: senderInstanceId,
          });
          prisma.memory.findFirst.mockResolvedValue({ id: 'me_dup' });

          await service
            .memoryUpdate(ctx, {
              taskId,
              selfInstanceId: senderInstanceId,
              memoryId: 'me_0000000001',
              level: 'global',
            })
            .then(
              () => {
                throw new Error('应当抛出 409');
              },
              (err: unknown) => {
                expect(err).toBeInstanceOf(ConflictException);
                expect(
                  (err as { getResponse(): unknown }).getResponse(),
                ).toMatchObject({ code: 'MEMORY_DUPLICATE' });
              },
            );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('global→team（主成员）：目标 teamId=执行团队、roleId=null', async () => {
          allowWorker();
          prisma.task.findUnique.mockResolvedValue(taskRow());
          prisma.memory.findUnique.mockResolvedValue(
            memoryRow({ level: 'global', teamId: null, contentHash: HASH }),
          );
          prisma.team.findUnique.mockResolvedValue({
            mainAgentMemberId: senderInstanceId,
          });
          prisma.memory.findFirst.mockResolvedValue(null);
          prisma.memory.update.mockResolvedValue({
            id: 'me_0000000001',
            level: 'team',
          } as never);

          await service.memoryUpdate(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_0000000001',
            level: 'team',
          });

          expect(prisma.memory.update).toHaveBeenCalledWith({
            where: { id: 'me_0000000001' },
            data: expect.objectContaining({
              level: 'team',
              teamId: taskTeamId,
              roleId: null,
            }),
          });
        });
      });

      it('schema 前置：memoryId 必填 + content/description/tags 至少一个（tools/call -32602 路径）', () => {
        expect(
          memoryUpdateSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_1',
            content: 'x',
          }).success,
        ).toBe(true);
        expect(
          memoryUpdateSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            memoryId: 'me_1',
          }).success,
        ).toBe(false);
        expect(
          memoryUpdateSchema.safeParse({
            taskId,
            selfInstanceId: senderInstanceId,
            content: 'x',
          }).success,
        ).toBe(false);
      });
    });

    describe('memory_list', () => {
      /** 团队维度归属通过：该 worker 有该团队会话（绑定成员 tmm_1，主成员同值）。 */
      const allowTeamWorker = (memberId = 'tmm_1', mainId = 'tmm_1') => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: memberId,
        });
        prisma.team.findUnique.mockResolvedValue({
          id: 'tm_1',
          name: 'T1',
          mainAgentMemberId: mainId,
        });
        prisma.teamMember.findFirst.mockResolvedValue({
          agentId: 'a_1',
          alias: 'M1',
        });
        prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      };

      it('团队上下文 level=team 直接落 teamId（createdBy=团队成员 id）', async () => {
        allowTeamWorker();
        idGen.nextId.mockResolvedValue('me_0000000010');
        prisma.memory.create.mockResolvedValue({
          id: 'me_0000000010',
          level: 'team',
        });

        const out = await service.memorySave(ctx, {
          teamId: 'tm_1',
          selfInstanceId: 'tmm_1',
          level: 'team',
          content: '团队经验',
        });

        expect(prisma.memory.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            level: 'team',
            taskId: null,
            teamId: 'tm_1',
            createdBy: 'tmm_1',
            sourceInstanceId: 'tmm_1',
            sourceType: 'agent',
          }),
        });
        expect(out).toEqual({
          memoryId: 'me_0000000010',
          level: 'team',
          status: 'created',
        });
      });

      it('团队上下文 level=global 非主成员 → 403（主 Agent 门保留）', async () => {
        allowTeamWorker('tmm_2', 'tmm_main');
        await expectCode(
          service.memorySave(ctx, {
            teamId: 'tm_1',
            selfInstanceId: 'tmm_2',
            level: 'global',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('团队上下文 level=task → 400 MEMORY_LEVEL_INVALID（任务级记忆已删除）', async () => {
        allowTeamWorker();
        await expectCode(
          service.memorySave(ctx, {
            teamId: 'tm_1',
            selfInstanceId: 'tmm_1',
            level: 'task' as never,
            content: 'x',
          }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('跨团队 teamId 写入 → 403（无该团队会话，维度间无回退）', async () => {
        denyWorker();
        await expectCode(
          service.memorySave(ctx, {
            teamId: 'tm_other',
            selfInstanceId: 'tmm_1',
            level: 'team',
            content: 'x',
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.create).not.toHaveBeenCalled();
      });

      it('Todo9 任务上下文 level=task → 400 MEMORY_LEVEL_INVALID（任务级记忆已删除，不触达 findMany）', async () => {
        allowWorker();
        await expectCode(
          service.memoryList(ctx, { taskId, level: 'task' as never }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('聚合 team+global 两级：OR 条件 + deletedAt null 过滤 + createdAt desc 排序', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: taskTeamId });
        prisma.memory.findMany.mockResolvedValue([
          {
            id: 'me_0000000002',
            level: 'global',
            content: '平台约定',
            description: null,
            tags: null,
            createdBy: 'tmm_main',
            createdAt: new Date('2026-08-08T00:00:02Z'),
            refCount: 0,
            lastUsedAt: null,
            autoInject: false,
            mergedIntoId: null,
            teamId: null,
            roleId: null,
          },
          {
            id: 'me_0000000001',
            level: 'team',
            content: '团队结论',
            description: null,
            tags: ['结论'],
            createdBy: senderInstanceId,
            createdAt: new Date('2026-08-08T00:00:01Z'),
            refCount: 0,
            lastUsedAt: null,
            autoInject: false,
            mergedIntoId: null,
            teamId: taskTeamId,
            roleId: null,
          },
        ]);

        const out = await service.memoryList(ctx, { taskId });

        expect(prisma.task.findUnique).toHaveBeenCalledWith({
          where: { id: taskId },
          select: { teamId: true },
        });
        expect(prisma.memory.findMany).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            OR: [{ level: 'team', teamId: taskTeamId }, { level: 'global' }],
          },
          orderBy: { createdAt: 'desc' },
        });
        // 无任何过滤参数 = 列出模式：只回元信息（不含 content），且不计引用计数。
        expect(out).toEqual([
          {
            id: 'me_0000000002',
            level: 'global',
            description: null,
            tags: null,
            refCount: 0,
            lastUsedAt: null,
            createdAt: '2026-08-08T00:00:02.000Z',
            autoInject: false,
            mergedIntoId: null,
            teamId: null,
            roleId: null,
          },
          {
            id: 'me_0000000001',
            level: 'team',
            description: null,
            tags: ['结论'],
            refCount: 0,
            lastUsedAt: null,
            createdAt: '2026-08-08T00:00:01.000Z',
            autoInject: false,
            mergedIntoId: null,
            teamId: taskTeamId,
            roleId: null,
          },
        ]);
        expect(prisma.memory.updateMany).not.toHaveBeenCalled();
      });

      it('query → content/description OR contains 透传 prisma 层过滤', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: taskTeamId });
        prisma.memory.findMany.mockResolvedValue([]);

        await service.memoryList(ctx, { taskId, query: '事务' });

        expect(prisma.memory.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              AND: expect.arrayContaining([
                expect.objectContaining({ OR: expect.any(Array) }),
                expect.objectContaining({
                  OR: [
                    { content: { contains: '事务' } },
                    { description: { contains: '事务' } },
                  ],
                }),
              ]),
            }),
          }),
        );
      });

      it('tags 内存过滤（须包含全部查询标签）+ limit 截断', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: taskTeamId });
        prisma.memory.findMany.mockResolvedValue([
          {
            id: 'me_1',
            level: 'team',
            content: 'A',
            tags: ['x', 'y'],
            createdBy: 'a',
            createdAt: new Date('2026-08-08T00:00:03Z'),
          },
          {
            id: 'me_2',
            level: 'team',
            content: 'B',
            tags: ['x'],
            createdBy: 'a',
            createdAt: new Date('2026-08-08T00:00:02Z'),
          },
          {
            id: 'me_3',
            level: 'global',
            content: 'C',
            tags: ['x', 'y'],
            createdBy: 'm',
            createdAt: new Date('2026-08-08T00:00:01Z'),
          },
        ]);

        const out = await service.memoryList(ctx, {
          taskId,
          tags: ['x', 'y'],
          limit: 2,
        });

        expect(out.map((r) => r.id)).toEqual(['me_1', 'me_3']);
      });

      it('level 入参收窄到单级：level=team 时 OR 仅含 team 分支', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: taskTeamId });
        prisma.memory.findMany.mockResolvedValue([]);

        await service.memoryList(ctx, { taskId, level: 'team' });

        expect(prisma.memory.findMany).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            OR: [{ level: 'team', teamId: taskTeamId }],
          },
          orderBy: { createdAt: 'desc' },
        });
      });

      it('level=project 已下线 → 400 MEMORY_INVALID（不触达 findMany）', async () => {
        allowWorker();
        await expectCode(
          service.memoryList(ctx, { taskId, level: 'project' as never }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_INVALID,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('任务不存在 → 404 PLATFORM_MCP_TASK_NOT_FOUND（不触达 findMany）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(null);
        await expectCode(
          service.memoryList(ctx, { taskId }),
          NotFoundException,
          PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('只读归属校验：无 Session → 403 PLATFORM_MCP_FORBIDDEN', async () => {
        denyWorker();
        await expectCode(
          service.memoryList(ctx, { taskId }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
      });

      it('task 无 teamId + 显式 level=team → 归属门 403（不触达 findMany）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: null });

        await expectCode(
          service.memoryList(ctx, { taskId, level: 'team' }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('task 无 teamId + level 未传 → 归属门 403（不触达 findMany）', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({ teamId: null });
        prisma.memory.findMany.mockResolvedValue([]);

        await expectCode(
          service.memoryList(ctx, { taskId }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('团队上下文检索聚合 team+global 两级（teamId 精确匹配）', async () => {
        allowTeamWorker();
        prisma.memory.findMany.mockResolvedValue([]);

        await service.memoryList(ctx, { teamId: 'tm_1' });

        expect(prisma.memory.findMany).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            OR: [{ level: 'team', teamId: 'tm_1' }, { level: 'global' }],
          },
          orderBy: { createdAt: 'desc' },
        });
      });

      it('团队上下文 level=team 收窄到单级', async () => {
        allowTeamWorker();
        prisma.memory.findMany.mockResolvedValue([]);

        await service.memoryList(ctx, { teamId: 'tm_1', level: 'team' });

        expect(prisma.memory.findMany).toHaveBeenCalledWith({
          where: {
            deletedAt: null,
            OR: [{ level: 'team', teamId: 'tm_1' }],
          },
          orderBy: { createdAt: 'desc' },
        });
      });

      it('团队上下文 level=task → 400 MEMORY_LEVEL_INVALID（任务级记忆已删除）', async () => {
        allowTeamWorker();
        await expectCode(
          service.memoryList(ctx, { teamId: 'tm_1', level: 'task' as never }),
          BadRequestException,
          PLATFORM_MCP_ERRORS.MEMORY_LEVEL_INVALID,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      it('跨团队 teamId 检索 → 403（无该团队会话）', async () => {
        denyWorker();
        await expectCode(
          service.memoryList(ctx, { teamId: 'tm_other' }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.memory.findMany).not.toHaveBeenCalled();
      });

      // memory-enhancement Todo 4：重要度排序 + 命中引用计数。
      describe('重要度排序 + 命中计数（mem-search-rank）', () => {
        // 用相对日期而非固定日期：断言只需要「新旧」这一相对关系。
        const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
        const row = (
          id: string,
          days: number,
          extra: {
            refCount?: number;
            lastUsedAt?: Date | null;
            tags?: string[];
          } = {},
        ) => ({
          id,
          level: 'team',
          content: `c-${id}`,
          description: null,
          tags: extra.tags ?? null,
          createdBy: 'a',
          createdAt: daysAgo(days),
          refCount: extra.refCount ?? 0,
          lastUsedAt: extra.lastUsedAt ?? null,
        });

        /** updateMany 收到的 id.in；未调用过则 null。 */
        const countedIds = (): string[] | null => {
          const call = prisma.memory.updateMany.mock.calls[0];
          return call ? (call[0].where.id.in as string[]) : null;
        };

        beforeEach(() => {
          allowTeamWorker();
        });

        it('排序：refCount=3 昨天 压过 refCount=0 今天（createdAt desc 时后者在前）', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_fresh', 0),
            row('me_hot', 1, { refCount: 3 }),
          ]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
          });

          expect(out.map((r) => r.id)).toEqual(['me_hot', 'me_fresh']);
        });

        it('排序：lastUsedAt 作为计龄基准——半年前建、昨天被引用的记忆压过半年前建的', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_stale', 180),
            row('me_used', 180, { lastUsedAt: daysAgo(1) }),
          ]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
          });

          expect(out.map((r) => r.id)).toEqual(['me_used', 'me_stale']);
        });

        it('排序：重要度相同时按 lastUsedAt ?? createdAt 新者优先（稳定）', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_a', 5),
            row('me_b', 2),
          ]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
          });

          expect(out.map((r) => r.id)).toEqual(['me_b', 'me_a']);
        });

        it('排序后仍以 limit 截断，且只计截断后的 id', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_1', 0),
            row('me_2', 1),
            row('me_3', 2),
          ]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
            limit: 2,
          });

          expect(out.map((r) => r.id)).toEqual(['me_1', 'me_2']);
          expect(countedIds()).toEqual(['me_1', 'me_2']);
        });

        it('计数：id.in 恰为返回的 N 条，不是 DB 候选全量', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_1', 0),
            row('me_2', 1),
            row('me_3', 2),
          ]);

          await service.memoryList(ctx, { teamId: 'tm_1', query: 'c' });

          expect(prisma.memory.updateMany).toHaveBeenCalledTimes(1);
          expect(countedIds()).toEqual(['me_1', 'me_2', 'me_3']);
          expect(prisma.memory.updateMany.mock.calls[0][0].data).toEqual({
            refCount: { increment: 1 },
            lastUsedAt: expect.any(Date),
          });
        });

        it('计数：tags 过滤淘汰的行不计入 id.in', async () => {
          prisma.memory.findMany.mockResolvedValue([
            row('me_keep', 0, { tags: ['x', 'y'] }),
            row('me_drop', 1, { tags: ['x'] }),
          ]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            tags: ['x', 'y'],
          });

          expect(out.map((r) => r.id)).toEqual(['me_keep']);
          expect(countedIds()).toEqual(['me_keep']);
          expect(countedIds()).not.toContain('me_drop');
        });

        it('计数：无结果时 updateMany 不调用', async () => {
          prisma.memory.findMany.mockResolvedValue([]);

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
          });

          expect(out).toEqual([]);
          expect(prisma.memory.updateMany).not.toHaveBeenCalled();
        });

        it('计数失败（updateMany reject）不影响返回：正常返回结果、不抛错，并记 warn', async () => {
          const warnSpy = jest
            .spyOn(Logger.prototype, 'warn')
            .mockImplementation(() => undefined);
          prisma.memory.findMany.mockResolvedValue([
            row('me_1', 0),
            row('me_2', 1),
          ]);
          prisma.memory.updateMany.mockRejectedValue(new Error('db down'));

          const out = await service.memoryList(ctx, {
            teamId: 'tm_1',
            query: 'c',
          });
          // fire-and-forget：让被拒绝的 promise 的 catch 微任务队列跑完。
          await new Promise((resolve) => setImmediate(resolve));

          expect(out.map((r) => r.id)).toEqual(['me_1', 'me_2']);
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('memory_list 引用计数失败'),
          );
          warnSpy.mockRestore();
        });

        it('非计数路径：memorySave / memoryUpdate 不触发 updateMany', async () => {
          prisma.memory.create.mockResolvedValue({
            id: 'me_0000000010',
            level: 'team',
          });
          prisma.memory.update.mockResolvedValue({
            id: 'me_0000000010',
            level: 'team',
          } as never);
          prisma.memory.findUnique.mockResolvedValue({
            id: 'me_0000000010',
            level: 'team',
            taskId: null,
            teamId: 'tm_1',
            content: 'x',
            description: null,
            tags: null,
            createdBy: 'tmm_1',
            deletedAt: null,
          });
          idGen.nextId.mockResolvedValue('me_0000000010');

          await service.memorySave(ctx, {
            teamId: 'tm_1',
            selfInstanceId: 'tmm_1',
            level: 'team',
            content: 'x',
          });
          await service.memoryUpdate(ctx, {
            teamId: 'tm_1',
            selfInstanceId: 'tmm_1',
            memoryId: 'me_0000000010',
            content: 'y',
          });

          expect(prisma.memory.update).toHaveBeenCalled();
          expect(prisma.memory.updateMany).not.toHaveBeenCalled();
        });
      });
    });

    // memory-enhancement Todo 8a：memory_archive / memory_merge（Agent 记忆整理入口）。
    describe('memory_archive / memory_merge（mem-mcp-tools）', () => {
      const teamId = 'tm_1';
      /** 团队维度归属通过：worker 有该团队会话（绑定成员 tmm_1）。 */
      const allowTeamWorker = () => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: 'tmm_1',
        });
      };
      const teamRow = (
        id: string,
        overrides: Record<string, unknown> = {},
      ) => ({
        id,
        level: 'team',
        taskId: null,
        teamId,
        roleId: null,
        content: `内容-${id}`,
        contentHash: null,
        description: null,
        tags: null,
        createdBy: 'tmm_1',
        createdAt: new Date('2026-08-08T00:00:00Z'),
        refCount: 0,
        mergedIntoId: null,
        deletedAt: null,
        ...overrides,
      });
      /** findUnique 按 id 分派 mock（archive 1 行、merge 2 行）。 */
      const rows = (map: Record<string, unknown>) => {
        prisma.memory.findUnique.mockImplementation(
          ({ where }: { where: { id: string } }) =>
            Promise.resolve(map[where.id] ?? null) as never,
        );
      };
      const archiveArgs = {
        teamId,
        selfInstanceId: 'tmm_1',
        memoryId: 'me_a',
      };
      const mergeArgs = {
        teamId,
        selfInstanceId: 'tmm_1',
        sourceId: 'me_a',
        targetId: 'me_b',
      };
      /** 事务回调里对 memory.update 的调用序列（$transaction 直通回调 → tx===prisma mock）。 */
      const updates = () =>
        prisma.memory.update.mock.calls.map((call) => ({
          where: call[0].where,
          data: call[0].data,
        }));

      describe('memory_archive', () => {
        it('本团队 team 级行 → 软删（deletedAt 落点），返回 status=archived', async () => {
          allowTeamWorker();
          rows({ me_a: teamRow('me_a') });
          prisma.memory.update.mockResolvedValue(teamRow('me_a') as never);

          const out = await service.memoryArchive(ctx, archiveArgs);

          expect(prisma.memory.update).toHaveBeenCalledWith({
            where: { id: 'me_a' },
            data: { deletedAt: expect.any(Date) },
          });
          expect(out).toEqual({
            memoryId: 'me_a',
            level: 'team',
            status: 'archived',
          });
        });

        it('归档后 memoryList 不再返回该行（软删落点被检索过滤）', async () => {
          allowTeamWorker();
          // 有状态内存 DB（findUnique 读当前行 / update 真落 deletedAt / findMany 滤软删行），
          // 使「归档 → 检索消失」成为一条端到端链路而非两个孤立断言。
          const db = new Map<string, Record<string, unknown>>([
            ['me_a', teamRow('me_a')],
          ]);
          prisma.memory.findUnique.mockImplementation(
            ({ where }: { where: { id: string } }) =>
              Promise.resolve({ ...(db.get(where.id) ?? null) }) as never,
          );
          prisma.memory.update.mockImplementation(
            ({
              where,
              data,
            }: {
              where: { id: string };
              data: { deletedAt?: Date };
            }) => {
              const row = { ...db.get(where.id), ...data };
              db.set(where.id, row);
              return Promise.resolve({ ...row }) as never;
            },
          );
          prisma.memory.findMany.mockImplementation(() => {
            const visible = [...db.values()].filter((r) => !r.deletedAt);
            return Promise.resolve(visible) as never;
          });

          await service.memoryArchive(ctx, archiveArgs);
          const out = await service.memoryList(ctx, { teamId });

          expect(db.get('me_a')?.deletedAt).toBeInstanceOf(Date);
          expect(out).toEqual([]);
        });

        it('跨团队 403：行 teamId ≠ 调用方团队 → MEMORY_FORBIDDEN（不写库）', async () => {
          allowTeamWorker();
          rows({ me_a: teamRow('me_a', { teamId: 'tm_other' }) });

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('global 行 403：不做 global 级整理入口（决策⑤）', async () => {
          allowTeamWorker();
          rows({ me_a: teamRow('me_a', { level: 'global', teamId: null }) });

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('role 行 403：不做 role 级整理入口', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { level: 'role', roleId: 'ar_dev' }),
          });

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('已归档行 → 404 MEMORY_NOT_FOUND（不重复软删）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', {
              deletedAt: new Date('2026-08-10T00:00:00Z'),
            }),
          });

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            NotFoundException,
            'MEMORY_NOT_FOUND',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('不存在 → 404 MEMORY_NOT_FOUND', async () => {
          allowTeamWorker();
          rows({});

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            NotFoundException,
            'MEMORY_NOT_FOUND',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
        });

        it('冒充 403：无会话归属 → PLATFORM_MCP_FORBIDDEN（不读行）', async () => {
          prisma.session.findFirst.mockResolvedValue(null);
          prisma.teamMember.findFirst.mockResolvedValue(null);
          prisma.session.findMany.mockResolvedValue([]);
          rows({ me_a: teamRow('me_a') });

          await expectCode(
            service.memoryArchive(ctx, archiveArgs),
            ForbiddenException,
            PLATFORM_MCP_ERRORS.FORBIDDEN,
          );
          expect(prisma.memory.findUnique).not.toHaveBeenCalled();
        });
      });

      describe('memory_merge', () => {
        beforeEach(() => {
          // 默认 claim 命中；全局默认 mock 是 { count: 0 }（= claim 落空），
          // 不覆盖会让每个 merge 用例都撞 404。
          prisma.memory.updateMany.mockResolvedValue({ count: 1 });
        });

        it('不变量（单事务）：先条件 claim 归档 source，再按事务内读到的 refCount 转移给 target', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { refCount: 3 }),
            me_b: teamRow('me_b', { refCount: 5 }),
          });

          const out = await service.memoryMerge(ctx, mergeArgs);

          expect(prisma.$transaction).toHaveBeenCalledTimes(1);
          // claim 是条件写：deletedAt:null 才是并发的裁决点（不再是事务外的软删检查）
          expect(prisma.memory.updateMany).toHaveBeenCalledWith({
            where: { id: 'me_a', deletedAt: null },
            data: { mergedIntoId: 'me_b', deletedAt: expect.any(Date) },
          });
          // 转移量在事务内读（claim 之后），不是复用事务外的前置检查读数
          expect(prisma.memory.findUnique).toHaveBeenCalledWith({
            where: { id: 'me_a' },
            select: { refCount: true },
          });
          const claimOrder =
            prisma.memory.updateMany.mock.invocationCallOrder[0];
          const readOrder =
            prisma.memory.findUnique.mock.invocationCallOrder.at(-1)!;
          const transferOrder =
            prisma.memory.update.mock.invocationCallOrder[0];
          expect(claimOrder).toBeLessThan(readOrder);
          expect(readOrder).toBeLessThan(transferOrder);
          // source 归档改由 claim 完成 → update 只剩 target 的计数转移
          expect(updates()).toEqual([
            { where: { id: 'me_b' }, data: { refCount: { increment: 3 } } },
          ]);
          expect(out).toEqual({
            merged: true,
            targetId: 'me_b',
            transferredRef: 3,
          });
        });

        it('并发保护：claim 落空（count=0）→ 404 MEMORY_NOT_FOUND，target 一次都不被转移', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { refCount: 3 }),
            me_b: teamRow('me_b', { refCount: 5 }),
          });
          // 前置检查通过后、事务执行前，source 被另一请求归档/认领 → 条件写落空
          prisma.memory.updateMany.mockResolvedValue({ count: 0 });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            NotFoundException,
            'MEMORY_NOT_FOUND',
          );
          expect(prisma.memory.update).not.toHaveBeenCalled();
          expect(prisma.memory.findUnique).not.toHaveBeenCalledWith({
            where: { id: 'me_a' },
            select: { refCount: true },
          });
        });

        it('并发保护：两次合并同一 source 只有一次转移（target 不出现 += 2N）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { refCount: 4 }),
            me_b: teamRow('me_b', { refCount: 5 }),
          });
          prisma.memory.updateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 });

          const first = await service.memoryMerge(ctx, mergeArgs);
          await expect(
            service.memoryMerge(ctx, mergeArgs),
          ).rejects.toBeInstanceOf(NotFoundException);

          expect(first.transferredRef).toBe(4);
          expect(updates()).toEqual([
            { where: { id: 'me_b' }, data: { refCount: { increment: 4 } } },
          ]);
        });

        it('转移量取事务内快照：并发命中的 +1 不丢（事务外读 3 → 按事务内 4 转移）', async () => {
          allowTeamWorker();
          let hits = 0;
          prisma.memory.findUnique.mockImplementation(
            ({
              where,
              select,
            }: {
              where: { id: string };
              select?: { refCount?: boolean };
            }) => {
              if (select?.refCount) {
                hits += 1;
                // claim 之后：期间一次 memory_list 命中计数 +1 已提交
                return Promise.resolve({ refCount: 4 }) as never;
              }
              return Promise.resolve(
                teamRow(where.id, where.id === 'me_a' ? { refCount: 3 } : {}),
              ) as never;
            },
          );

          const out = await service.memoryMerge(ctx, mergeArgs);

          expect(hits).toBe(1);
          expect(updates()).toEqual([
            { where: { id: 'me_b' }, data: { refCount: { increment: 4 } } },
          ]);
          expect(out.transferredRef).toBe(4);
        });

        it('transferredRef=0 也走同一事务（source 零引用不必特殊处理）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { refCount: 0 }),
            me_b: teamRow('me_b', { refCount: 2 }),
          });

          const out = await service.memoryMerge(ctx, mergeArgs);

          expect(updates()[0]).toEqual({
            where: { id: 'me_b' },
            data: { refCount: { increment: 0 } },
          });
          expect(out.transferredRef).toBe(0);
        });

        it('同 id → 400 MEMORY_INVALID（不触达行、不开事务）', async () => {
          allowTeamWorker();

          await expectCode(
            service.memoryMerge(ctx, { ...mergeArgs, targetId: 'me_a' }),
            BadRequestException,
            PLATFORM_MCP_ERRORS.MEMORY_INVALID,
          );
          expect(prisma.memory.findUnique).not.toHaveBeenCalled();
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('source 已归档 → 404（重复合并不可执行）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', {
              deletedAt: new Date('2026-08-10T00:00:00Z'),
            }),
            me_b: teamRow('me_b'),
          });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            NotFoundException,
            'MEMORY_NOT_FOUND',
          );
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('target 已归档 → 404', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a'),
            me_b: teamRow('me_b', {
              deletedAt: new Date('2026-08-10T00:00:00Z'),
            }),
          });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            NotFoundException,
            'MEMORY_NOT_FOUND',
          );
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('跨团队 403：source 属他人团队 → MEMORY_FORBIDDEN（不开事务）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a', { teamId: 'tm_other' }),
            me_b: teamRow('me_b'),
          });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('global 行 403：target 为 global 时拒绝（决策⑤）', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a'),
            me_b: teamRow('me_b', { level: 'global', teamId: null }),
          });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('role 行 403：target 为 role 时拒绝', async () => {
          allowTeamWorker();
          rows({
            me_a: teamRow('me_a'),
            me_b: teamRow('me_b', { level: 'role', roleId: 'ar_dev' }),
          });

          await expectCode(
            service.memoryMerge(ctx, mergeArgs),
            ForbiddenException,
            'MEMORY_FORBIDDEN',
          );
          expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('入参只读：refCount / mergedIntoId / deletedAt 由服务端决定，不接受 Agent 传入', () => {
          expect(
            memoryArchiveSchema.safeParse({
              teamId,
              selfInstanceId: 'tmm_1',
              memoryId: 'me_a',
              refCount: 99,
            }).success,
          ).toBe(true);
          expect(
            memoryArchiveSchema.safeParse({
              teamId,
              selfInstanceId: 'tmm_1',
              memoryId: 'me_a',
              mergedIntoId: 'me_x',
            }).success,
          ).toBe(true);
          const parsed = memoryMergeSchema.safeParse({
            teamId,
            selfInstanceId: 'tmm_1',
            sourceId: 'me_a',
            targetId: 'me_b',
          });
          expect(parsed.success).toBe(true);
          if (parsed.success) {
            expect(parsed.data).toEqual({
              teamId,
              selfInstanceId: 'tmm_1',
              sourceId: 'me_a',
              targetId: 'me_b',
            });
          }
          expect(
            memoryMergeSchema.safeParse({
              teamId,
              selfInstanceId: 'tmm_1',
              sourceId: 'me_a',
            }).success,
          ).toBe(false);
          // 2026-11-17：selfInstanceId 已可选（平台按会话推断身份）→ 省略也合法
          expect(
            memoryArchiveSchema.safeParse({ teamId, memoryId: 'me_a' }).success,
          ).toBe(true);
          // 只读字段由服务端决定：schema 层面 strip（不由 Agent 写入），此处仅断言解析成功
          const withReadonly = memoryArchiveSchema.safeParse({
            teamId,
            memoryId: 'me_a',
            refCount: 99,
          });
          expect(withReadonly.success).toBe(true);
          expect(
            (withReadonly as { data?: Record<string, unknown> }).data,
          ).not.toHaveProperty('refCount');
        });

        it('归档后不再出现在 memoryList 结果（source 软删、target 留存且引用计数已转移）', async () => {
          allowTeamWorker();
          const db = new Map<string, Record<string, unknown>>([
            ['me_a', teamRow('me_a', { refCount: 3 })],
            ['me_b', teamRow('me_b', { refCount: 5 })],
          ]);
          prisma.memory.findUnique.mockImplementation(
            ({ where }: { where: { id: string } }) =>
              Promise.resolve({ ...(db.get(where.id) ?? null) }) as never,
          );
          prisma.memory.update.mockImplementation(
            ({
              where,
              data,
            }: {
              where: { id: string };
              data: {
                refCount?: { increment: number };
                mergedIntoId?: string;
                deletedAt?: Date;
              };
            }) => {
              const prev = db.get(where.id) ?? {};
              const refCount =
                data.refCount?.increment === undefined
                  ? prev.refCount
                  : Number(prev.refCount ?? 0) + data.refCount.increment;
              const row = { ...prev, ...data, refCount };
              db.set(where.id, row);
              return Promise.resolve({ ...row }) as never;
            },
          );
          prisma.memory.findMany.mockImplementation(
            () =>
              Promise.resolve(
                [...db.values()].filter((r) => !r.deletedAt),
              ) as never,
          );
          // claim 与 memory_list 的命中计数共用 updateMany：前者按 deletedAt:null
          // 条件落 deletedAt/mergedIntoId，后者在本用例里不改内存 DB。
          prisma.memory.updateMany.mockImplementation(
            ({
              where,
              data,
            }: {
              where: {
                id?: string | { in: string[] };
                deletedAt?: Date | null;
              };
              data: { mergedIntoId?: string; deletedAt?: Date };
            }) => {
              if (typeof where.id !== 'string')
                return Promise.resolve({ count: 0 });
              const prev = db.get(where.id);
              if (!prev || prev.deletedAt) return Promise.resolve({ count: 0 });
              db.set(where.id, { ...prev, ...data });
              return Promise.resolve({ count: 1 });
            },
          );

          await service.memoryMerge(ctx, mergeArgs);
          const out = await service.memoryList(ctx, { teamId });

          expect(out.map((r) => r.id)).toEqual(['me_b']);
          expect(db.get('me_b')?.refCount).toBe(8);
          expect(db.get('me_a')?.deletedAt).toBeInstanceOf(Date);
          expect(db.get('me_a')?.mergedIntoId).toBe('me_b');
        });
      });
    });
  });

  describe('team_view / my_profile（团队感知，只读，tc-mcp-l1 Todo 3）', () => {
    const mainInstanceId = 'tmm_main';

    describe('team_view', () => {
      const directoryUser = {
        id: 'eu_0000000001',
        externalId: 'id:GuoLong',
        displayName: '企微用户-Song',
        name: '宋工',
        position: '前端负责人',
        company: '宁德时代',
        contact: 'song@example.com',
        source: 'wecom_aibot',
        firstMessageAt: null,
        lastMessageAt: new Date('2026-11-10T07:42:00.000Z'),
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        updatedAt: new Date('2026-11-10T07:42:00.000Z'),
      };

      it('taskId 模式：返回成员列表（含会话实时状态）+ teamId + 外部用户档案', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue({
          id: taskId,
          teamId: 'tm_1',
        });
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: mainInstanceId,
        });
        prisma.teamMember.findMany.mockResolvedValue([
          {
            id: mainInstanceId,
            agentId: 'a_pm',
            alias: '项目经理-1',
            seq: 1,
            agent: { name: '项目经理' },
            role: { key: 'project_manager', name: '项目经理' },
          },
          {
            id: 'tmm_dev',
            agentId: 'a_dev',
            alias: '开发者-1',
            seq: 1,
            agent: { name: '开发者' },
            role: { key: 'developer', name: '开发者' },
          },
        ]);
        prisma.session.findMany.mockResolvedValue([
          { id: 's_1', status: 'running', teamMemberId: mainInstanceId },
        ]);
        // 外部用户目录：team_group 频道 + external 消息聚合 + 实体
        prisma.chatChannel.findMany.mockResolvedValue([{ id: channelId }]);
        prisma.message.groupBy.mockResolvedValue([
          {
            externalUserId: 'eu_0000000001',
            _count: { _all: 3 },
            _max: { createdAt: new Date('2026-11-10T07:42:00.000Z') },
          },
        ]);
        prisma.externalUser.findMany.mockResolvedValue([directoryUser]);

        const out = await service.teamView(ctx, { taskId });

        // 任务维度归属校验沿用 assertWorkerTask（tm_ 前缀误传由 resolveExecContext 拦截）
        expect(prisma.session.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ workerId }),
          }),
        );
        expect(prisma.teamMember.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { teamId: 'tm_1' } }),
        );
        expect(prisma.session.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              teamMemberId: { in: [mainInstanceId, 'tmm_dev'] },
              status: { not: 'archived' },
            },
          }),
        );
        // 外部用户口径：该团队 team_group 未删除频道 + external 消息聚合
        expect(prisma.chatChannel.findMany).toHaveBeenCalledWith({
          where: { teamId: 'tm_1', type: 'team_group', deletedAt: null },
          select: { id: true },
        });
        expect(prisma.message.groupBy).toHaveBeenCalledWith(
          expect.objectContaining({
            by: ['externalUserId'],
            where: expect.objectContaining({
              channelId: { in: [channelId] },
              senderType: 'external',
              externalUserId: { not: null },
            }),
          }),
        );
        expect(out).toEqual({
          taskId,
          teamId: 'tm_1',
          pendingReceipts: { pending: 0, total: 0 },
          members: [
            {
              id: mainInstanceId,
              agentId: 'a_pm',
              alias: '项目经理-1',
              role: 'project_manager',
              seq: 1,
              main: true,
              sessionStatus: 'running',
              sessionId: 's_1',
            },
            {
              id: 'tmm_dev',
              agentId: 'a_dev',
              alias: '开发者-1',
              role: 'developer',
              seq: 1,
              main: false,
              sessionStatus: null,
              sessionId: null,
            },
          ],
          externalUsers: [
            {
              id: 'eu_0000000001',
              name: '宋工',
              displayName: '企微用户-Song',
              position: '前端负责人',
              company: '宁德时代',
              contact: 'song@example.com',
              source: 'wecom_aibot',
              externalId: 'id:GuoLong',
              messageCount: 3,
              lastMessageAt: '2026-11-10T07:42:00.000Z',
            },
          ],
        });
      });

      it('taskId 模式：无团队成员 → members 为空数组；任务无团队 → externalUsers 为空', async () => {
        allowWorker();
        // 第 1 次：assertWorkerTask 的 teamIdOfTask（有团队才能过归属校验）；
        // 第 2 次：teamView 取视图任务（防御历史 teamId=null 行）
        prisma.task.findUnique
          .mockResolvedValueOnce({ teamId: 'tm_1' } as any)
          .mockResolvedValueOnce({ id: taskId, teamId: null } as any);
        prisma.teamMember.findMany.mockResolvedValue([]);
        const out = await service.teamView(ctx, { taskId });

        expect(out.members).toEqual([]);
        expect(out.externalUsers).toEqual([]);
        expect(out.teamId).toBeNull();
        expect(prisma.chatChannel.findMany).not.toHaveBeenCalled();
      });

      /**
       * 跨群调用放宽（2026-11-17 用户实测）：成员在多个群都有席位，但只有「当前会话」
       * 那个群有 memberKey 会话。旧实现要求 memberKey 能查到会话 ⇒ 其它群一律 403
       * 「不是这个群的会话成员」——明明是该群成员却发不了消息（group_post 场景）。
       *
       * 新口径：`selfInstanceId` 是**目标团队的真实席位**即放行。
       */
      it('跨群：席位属于目标团队但无该成员会话 → 放行', async () => {
        prisma.session.findFirst.mockResolvedValue(null);
        prisma.teamMember.findFirst.mockResolvedValue(null);
        prisma.session.findMany.mockResolvedValue([]);
        // resolveCallerSeat：worker 会话 → 席位 tmm_2 → 成员 mbr_1 → tm_2 的席位
        prisma.session.findMany.mockResolvedValue([
          { id: 's_2', teamMemberId: 'tmm_2' },
        ]);
        prisma.teamMember.findUnique.mockResolvedValue({
          teamId: 'tm_2',
          memberId: 'mbr_1',
        });
        prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_2' });
        await expect(
          (service as any).assertWorkerTeam(ctx, 'tm_2', 'tmm_2'),
        ).resolves.toMatchObject({ memberId: 'tmm_2' });
      });

      /**
       * 回归（2026-11-17 agent 实测）：team_view 此前**不把 selfInstanceId 透传给
       * resolveExecContext**，多会话 worker 上无论传 mbr_/tmm_/s_ 组合一律 403。
       */
      it('多会话 worker：显式 selfInstanceId 透传到归属校验（不被会话歧义卡住）', async () => {
        // worker 上有两个会话 → 省略身份必然歧义
        prisma.session.findMany.mockResolvedValue([
          { id: 's_other', teamMemberId: 'tmm_other' },
          { id: 's_2', teamMemberId: 'tmm_2' },
        ]);
        prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_2' });
        prisma.team.findUnique.mockResolvedValue({ name: '另一个群' });
        prisma.teamMember.findMany.mockResolvedValue([]);
        prisma.message.groupBy.mockResolvedValue([]);
        prisma.externalUser.findMany.mockResolvedValue([]);

        const out = await service.teamView(ctx, {
          teamId: 'tm_2',
          selfInstanceId: 'tmm_2',
        });
        expect(out.teamId).toBe('tm_2');
      });

      it('跨群：席位不属于目标团队 → 仍 403（防跨团队冒充）', async () => {
        prisma.session.findFirst.mockResolvedValue(null);
        prisma.teamMember.findFirst.mockResolvedValue(null);
        prisma.session.findMany.mockResolvedValue([]);
        // 该 worker 上没有会话（否则 adoptOrphanedSession 会把 findMany 的结果当成孤儿会话收养）
        prisma.session.findMany.mockResolvedValue([]);
        prisma.teamMember.findUnique.mockResolvedValue({
          teamId: 'tm_other',
          memberId: 'mbr_1',
        });
        // 目标团队里没有该成员的席位 → 403
        prisma.teamMember.findFirst.mockResolvedValue(null);
        await expect(
          (service as any).assertWorkerTeam(ctx, 'tm_2', 'tmm_2'),
        ).rejects.toMatchObject({
          response: { code: 'PLATFORM_MCP_FORBIDDEN' },
        });
      });

      it('teamId 模式：经 assertWorkerTeam 校验后返回 teamId + 成员 + 外部用户（pendingReceipts 恒零）', async () => {
        // 团队维度归属：worker 有该团队会话（绑定成员）
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: senderInstanceId,
        } as any);
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: senderInstanceId,
        } as any);
        prisma.teamMember.findMany.mockResolvedValue([
          {
            id: senderInstanceId,
            agentId: senderAgentId,
            alias: '开发者-1',
            seq: 1,
            agent: { name: '开发者' },
            role: { key: 'developer', name: '开发者' },
          },
        ]);
        prisma.chatChannel.findMany.mockResolvedValue([{ id: channelId }]);
        prisma.message.groupBy.mockResolvedValue([
          {
            externalUserId: 'eu_0000000001',
            _count: { _all: 2 },
            _max: { createdAt: new Date('2026-11-10T07:42:00.000Z') },
          },
        ]);
        prisma.externalUser.findMany.mockResolvedValue([directoryUser]);

        // teamView 会用 session.findMany 批量查成员会话状态；这里只要身份解析那条有值，
        // 成员状态查询返回空（否则 members[].sessionId 会带出默认 mock 的会话）
        prisma.session.findMany.mockImplementation(async (q: any) =>
          q?.where?.workerId
            ? [{ id: 's_default', teamMemberId: 'tmm_sender' }]
            : [],
        );

        const out = await service.teamView(ctx, { teamId: 'tm_1' });

        // team 维度校验：assertWorkerTeam（teamId + workerId 会话归属）
        expect(prisma.session.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ workerId }),
          }),
        );
        // 不再读任务、不计回执
        expect(prisma.task.findUnique).not.toHaveBeenCalled();
        expect(receiptsService.countPending).not.toHaveBeenCalled();
        expect(out.taskId).toBeNull();
        expect(out.teamId).toBe('tm_1');
        expect(out.pendingReceipts).toEqual({ pending: 0, total: 0 });
        expect(out.members).toHaveLength(1);
        expect(out.members[0]).toMatchObject({
          id: senderInstanceId,
          main: true,
          sessionStatus: null,
          sessionId: null,
        });
        expect(out.externalUsers).toEqual([
          expect.objectContaining({
            id: 'eu_0000000001',
            name: '宋工',
            messageCount: 2,
          }),
        ]);
      });

      it('externalUserName 透传目录关键字过滤（name/displayName 模糊匹配）', async () => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_team',
          teamMemberId: senderInstanceId,
        } as any);
        prisma.team.findUnique.mockResolvedValue({
          mainAgentMemberId: senderInstanceId,
        } as any);
        prisma.teamMember.findMany.mockResolvedValue([]);
        prisma.chatChannel.findMany.mockResolvedValue([{ id: channelId }]);
        prisma.message.groupBy.mockResolvedValue([
          {
            externalUserId: 'eu_0000000001',
            _count: { _all: 1 },
            _max: { createdAt: new Date('2026-11-10T07:42:00.000Z') },
          },
        ]);
        prisma.externalUser.findMany.mockResolvedValue([directoryUser]);

        await service.teamView(ctx, {
          teamId: 'tm_1',
          externalUserName: '  宋工  ',
        });

        expect(prisma.externalUser.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              OR: [
                { name: { contains: '宋工' } },
                { displayName: { contains: '宋工' } },
              ],
            }),
          }),
        );
      });

      it('taskId 与 teamId 都缺 → 400（提示团队直聊传 teamId、任务内传 taskId）', async () => {
        await expect(service.teamView(ctx, {})).rejects.toMatchObject({
          status: 400,
        });
        expect(prisma.session.findFirst).not.toHaveBeenCalled();
      });

      it('tm_ 误传到 taskId / t_ 误传到 teamId → 400 前缀校验', async () => {
        await expect(
          service.teamView(ctx, { taskId: 'tm_0000000001' }),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
          service.teamView(ctx, { teamId: 't_0000000001' }),
        ).rejects.toMatchObject({ status: 400 });
      });

      it('任务不存在 → 404 PLATFORM_MCP_TASK_NOT_FOUND', async () => {
        allowWorker();
        prisma.task.findUnique.mockResolvedValue(null);
        await expectCode(
          service.teamView(ctx, { taskId }),
          NotFoundException,
          PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        );
        expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      });

      it('taskId 只读归属校验：无 Session → 403 PLATFORM_MCP_FORBIDDEN', async () => {
        denyWorker();
        await expectCode(
          service.teamView(ctx, { taskId }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
      });

      it('teamId 只读归属校验：无团队 Session → 403 PLATFORM_MCP_FORBIDDEN（防越权）', async () => {
        prisma.session.findFirst.mockResolvedValue(null);
        prisma.teamMember.findFirst.mockResolvedValue(null);
        prisma.session.findMany.mockResolvedValue([]);
        await expectCode(
          service.teamView(ctx, { teamId: 'tm_999' }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      });
    });

    describe('my_profile', () => {
      const longPrompt = 'x'.repeat(600);
      const roleCapabilities = { 'chat.post': true, 'task.create': false };
      const agentRow = (overrides: Record<string, unknown> = {}) => ({
        id: senderInstanceId,
        teamId: 'tm_1',
        agentId: senderAgentId,
        alias: '开发者-1',
        seq: 1,
        workDir: '/data/vteam-worker/developer-1',
        agent: {
          id: senderAgentId,
          name: '开发者',
          prompt: longPrompt,
          defaultModelId: 'm_1',
          policyId: 'ep_developer',
        },
        role: {
          id: 'ar_developer',
          key: 'developer',
          name: '开发者',
          capabilities: roleCapabilities,
        },
        ...overrides,
      });

      it('返回自身配置：角色/effectivePermission（岗位能力矩阵）/模型 + prompt 摘要截断（前 500 字符）', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(agentRow() as any);

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(prisma.session.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { teamId: 'tm_1', workerId, teamMemberId: senderInstanceId },
          }),
        );
        expect(prisma.teamMember.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: senderInstanceId },
            select: expect.objectContaining({
              role: expect.objectContaining({
                select: expect.objectContaining({
                  id: true,
                  key: true,
                  capabilities: true,
                }),
              }),
            }),
          }),
        );
        expect(prisma.teamMember.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            select: expect.not.objectContaining({
              permissionScope: expect.anything(),
            }),
          }),
        );
        // capability model：my_profile 不再读 ExecutionPolicy（岗位能力矩阵即权威）。
        expect(executionPolicyService.resolveByRole).not.toHaveBeenCalled();
        expect(executionPolicyService.resolveByAgent).not.toHaveBeenCalled();
        expect(out).toEqual({
          taskId,
          instanceId: senderInstanceId,
          agentId: senderAgentId,
          name: '开发者',
          role: 'developer',
          alias: '开发者-1',
          seq: 1,
          workDir: '/data/vteam-worker/developer-1',
          defaultModelId: 'm_1',
          effectivePermission: {
            roleId: 'ar_developer',
            roleKey: 'developer',
            capabilities: roleCapabilities,
          },
          agentName: 'vteam-developer',
          promptSummary: 'x'.repeat(500),
          promptTruncated: true,
          groups: [],
        });
      });

      it('prompt 长度 ≤500 → 原样返回 + promptTruncated=false', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(
          agentRow({
            agent: {
              id: senderAgentId,
              name: '开发者',
              role: 'developer',
              prompt: '简短提示词',
              defaultModelId: null,
            },
          }),
        );

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(out.promptSummary).toBe('简短提示词');
        expect(out.promptTruncated).toBe(false);
      });

      it('岗位 capabilities 为 NULL → effectivePermission.capabilities = {}（default-allow 语义）', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(
          agentRow({
            role: {
              id: 'ar_custom',
              key: 'custom-x',
              name: '自定义',
              capabilities: null,
            },
          }),
        );

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(out.effectivePermission).toEqual({
          roleId: 'ar_custom',
          roleKey: 'custom-x',
          capabilities: {},
        });
        expect(out.agentName).toBe('vteam-custom-x');
        expect(out).not.toHaveProperty('permissionScope');
        expect(out).not.toHaveProperty('toolEffects');
        expect(out).not.toHaveProperty('deprecated');
      });

      it('成员未绑角色 → effectivePermission=null（不读 Agent 策略）；role/agentName 回退', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(
          agentRow({
            agent: {
              id: senderAgentId,
              name: '未命名',
              prompt: 'p',
              defaultModelId: null,
              policyId: 'ep_agent_deny',
            },
            role: null,
          }),
        );

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(executionPolicyService.resolveByRole).not.toHaveBeenCalled();
        expect(executionPolicyService.resolveByAgent).not.toHaveBeenCalled();
        expect(out.effectivePermission).toBeNull();
        expect(out.role).toBeNull();
        expect(out.agentName).toBe('vteam-developer');
      });

      it('自定义岗位 → effectivePermission 暴露岗位能力矩阵；执行 Agent 策略不参与', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(
          agentRow({
            agent: {
              id: senderAgentId,
              name: '数据分析师',
              agentKey: 'data-analyst',
              prompt: 'p',
              defaultModelId: null,
              policyId: 'ep_0000000009',
            },
            role: {
              id: 'ar_c_data',
              key: 'data-analyst',
              name: '数据分析师',
              capabilities: { 'doc.read': true, 'skill.create': false },
            },
          }),
        );

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(executionPolicyService.resolveByRole).not.toHaveBeenCalled();
        expect(executionPolicyService.resolveByAgent).not.toHaveBeenCalled();
        expect(out.effectivePermission).toEqual({
          roleId: 'ar_c_data',
          roleKey: 'data-analyst',
          capabilities: { 'doc.read': true, 'skill.create': false },
        });
        expect(out.agentName).toBe('vteam-data-analyst');
      });

      it('突变检测：岗位能力矩阵与执行 Agent 策略冲突 → 岗位决定 effectivePermission', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(
          agentRow({
            agent: {
              id: senderAgentId,
              name: '开发者',
              prompt: 'p',
              defaultModelId: null,
              policyId: 'ep_agent_deny',
            },
            role: {
              id: 'ar_developer',
              key: 'developer',
              name: '开发者',
              capabilities: { 'task.create': true, 'chat.post': false },
            },
          }),
        );

        const out = await service.myProfile(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
        });

        expect(executionPolicyService.resolveByRole).not.toHaveBeenCalled();
        expect(executionPolicyService.resolveByAgent).not.toHaveBeenCalled();
        expect(out.effectivePermission).toEqual({
          roleId: 'ar_developer',
          roleKey: 'developer',
          capabilities: { 'task.create': true, 'chat.post': false },
        });
      });

      it('实例不在任务团队 → 404 PLATFORM_MCP_TASK_NOT_FOUND', async () => {
        allowWorker();
        prisma.teamMember.findFirst.mockResolvedValue(null);
        await expectCode(
          service.myProfile(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
          }),
          NotFoundException,
          PLATFORM_MCP_ERRORS.TASK_NOT_FOUND,
        );
      });

      it('归属 403：selfInstanceId 与 session.teamMemberId 不一致（防冒充）', async () => {
        prisma.session.findFirst.mockResolvedValue({
          id: 's_1',
          agentId: 'a_other',
          teamMemberId: 'tmm_other',
        });
        await expectCode(
          service.myProfile(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
          }),
          ForbiddenException,
          PLATFORM_MCP_ERRORS.FORBIDDEN,
        );
        expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      });
    });
  });

  describe('team_add_member（成员申请增员确认门，L2 自治）', () => {
    const mainInstanceId = 'tmm_main';

    /** 主成员归属校验通过（session 绑定主成员）。 */
    const allowMainWorker = () => allowWorkerAs(mainInstanceId);

    /** 默认基线：主成员任务 + 目标 agent 存在 + 未加入 + 无 pending 申请。 */
    const mockBaseline = (
      opts: { existing?: unknown; pending?: unknown[] } = {},
    ) => {
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: mainInstanceId,
      });
      prisma.agent.findUnique.mockResolvedValue({
        id: 'a_developer',
        name: '开发者',
        role: 'developer',
      });
      prisma.teamMember.findFirst.mockResolvedValue(opts.existing ?? null);
      prisma.agentQuestion.findMany.mockResolvedValue(opts.pending ?? []);
    };

    /** 捕获 createForPlatform 注册的 onResolved 钩子（teamAddMember 闭包）。 */
    const captureHook = () => {
      let hook:
        | ((args: {
            answers: string[][] | null;
            actor: { type: string; id: string };
          }) => Promise<void>)
        | null = null;
      questionsService.createForPlatform.mockImplementation(
        async (
          _taskId: string,
          _question: unknown,
          opts: {
            onResolved?: (args: {
              answers: string[][] | null;
              actor: { type: string; id: string };
            }) => Promise<void>;
          },
        ) => {
          hook = opts.onResolved ?? null;
          return { id: 'aq_1', requestId: 'que_platform_0000000001' };
        },
      );
      return () => hook;
    };

    it('非主成员不再被身份门拒绝 → 创建确认请求（原 403 已移除）；requesterInstanceId=调用方（自批校验输入）', async () => {
      allowWorker();
      mockBaseline();
      questionsService.createForPlatform.mockResolvedValue({
        id: 'aq_1',
        requestId: 'que_platform_0000000001',
      });
      const result = await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        agentId: 'a_developer',
      });
      expect(result).toMatchObject({
        requestId: 'que_platform_0000000001',
        taskId: 'team:tm_1',
        agentId: 'a_developer',
      });
      expect(questionsService.createForPlatform).toHaveBeenCalledTimes(1);
      expect(questionsService.createForPlatform).toHaveBeenCalledWith(
        '',
        expect.anything(),
        expect.objectContaining({
          teamId: 'tm_1',
          requesterInstanceId: senderInstanceId,
        }),
      );
    });

    it('申请成功：createForPlatform 创建确认请求（question 文案/options/onResolved 注册）→ 返回 requestId', async () => {
      allowMainWorker();
      mockBaseline();
      questionsService.createForPlatform.mockResolvedValue({
        id: 'aq_1',
        requestId: 'que_platform_0000000001',
      });

      const result = await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
        alias: '开发者-2',
        workDir: '/data/vteam-worker/dev2',
      });

      expect(questionsService.createForPlatform).toHaveBeenCalledWith(
        '',
        {
          question: '申请将 开发者（别名 开发者-2）加入团队，是否确认？',
          header: '团队增员确认',
          options: ['确认', '拒绝'],
        },
        expect.objectContaining({
          agentId: 'a_developer',
          teamId: 'tm_1',
          requesterInstanceId: mainInstanceId,
          onResolved: expect.any(Function),
        }),
      );
      expect(result).toEqual({
        requestId: 'que_platform_0000000001',
        taskId: 'team:tm_1',
        agentId: 'a_developer',
        alias: '开发者-2',
      });
    });

    it('无 alias → 申请文案不含「（别名 xxx）」', async () => {
      allowMainWorker();
      mockBaseline();
      questionsService.createForPlatform.mockResolvedValue({
        id: 'aq_1',
        requestId: 'que_platform_0000000001',
      });

      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
      });

      expect(questionsService.createForPlatform).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          question: '申请将 开发者 加入团队，是否确认？',
        }),
        expect.objectContaining({ teamId: 'tm_1' }),
      );
    });

    it('任务不属于任何团队（findTaskTeamGate 返回 null teamId）→ 400（不静默继续）', async () => {
      // 命中内存活跃集合快路径：assertWorkerTask 提前放行，使「无团队任务」能走到本工具的团队解析。
      workerDispatcher.isAgentExecuting.mockReturnValue(
        new Set([mainInstanceId]),
      );
      prisma.task.findUnique.mockResolvedValue({ id: taskId, teamId: null });
      await expect(
        service.teamAddMember(ctx, {
          taskId,
          selfInstanceId: mainInstanceId,
          agentId: 'a_developer',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(questionsService.createForPlatform).not.toHaveBeenCalled();
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
    });

    it('重复加入（该 agent 已在团队）→ 400 AGENT_ALREADY_IN_TEAM（不创建确认请求）', async () => {
      allowMainWorker();
      mockBaseline({ existing: { id: 'ta_existing' } });
      await expectCode(
        service.teamAddMember(ctx, {
          taskId,
          selfInstanceId: mainInstanceId,
          agentId: 'a_developer',
        }),
        BadRequestException,
        PLATFORM_MCP_ERRORS.AGENT_ALREADY_IN_TEAM,
      );
      expect(questionsService.createForPlatform).not.toHaveBeenCalled();
    });

    it('pending 重复申请 → 409 PENDING_APPLICATION（等待确认中）', async () => {
      allowMainWorker();
      mockBaseline({
        pending: [
          {
            requestId: 'que_platform_0000000001',
            content: {
              source: 'platform',
              action: 'team_add_member',
              agentId: 'a_developer',
            },
          },
        ],
      });
      await expectCode(
        service.teamAddMember(ctx, {
          taskId,
          selfInstanceId: mainInstanceId,
          agentId: 'a_developer',
        }),
        ConflictException,
        PLATFORM_MCP_ERRORS.PENDING_APPLICATION,
      );
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { taskId: 'team:tm_1', status: 'pending' },
        }),
      );
      expect(questionsService.createForPlatform).not.toHaveBeenCalled();
    });

    it('pending 但非本 agent 申请 → 不冲突（继续创建）', async () => {
      allowMainWorker();
      mockBaseline({
        pending: [
          {
            requestId: 'que_platform_0000000002',
            content: {
              source: 'platform',
              action: 'team_add_member',
              agentId: 'a_tester',
            },
          },
        ],
      });
      questionsService.createForPlatform.mockResolvedValue({
        id: 'aq_1',
        requestId: 'que_platform_0000000001',
      });

      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
      });
      expect(questionsService.createForPlatform).toHaveBeenCalled();
    });

    it('确认回调（任务上下文）→ 经 findTaskTeamGate 解析团队后 addMember 落库（不走 updateTeam）', async () => {
      allowMainWorker();
      mockBaseline();
      const getHook = captureHook();
      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
        alias: '开发者-2',
      });

      await getHook()!({
        answers: [['确认']],
        actor: { type: 'user', id: 'u_1' },
      });

      expect(prisma.task.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: taskId } }),
      );
      expect(teamsService.addMember).toHaveBeenCalledWith('tm_1', {
        agentId: 'a_developer',
        alias: '开发者-2',
      });
      expect(tasksService.updateTeam).not.toHaveBeenCalled();
    });

    it('确认回调携带 workDir → addMember 透传（actor 不参与落库，主 Agent/用户同路径）', async () => {
      allowMainWorker();
      mockBaseline();
      const getHook = captureHook();
      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
        workDir: '/data/vteam-worker/dev2',
      });

      await getHook()!({
        answers: [['确认']],
        actor: { type: 'agent', id: mainInstanceId },
      });

      expect(teamsService.addMember).toHaveBeenCalledWith('tm_1', {
        agentId: 'a_developer',
        workDir: '/data/vteam-worker/dev2',
      });
      expect(tasksService.updateTeam).not.toHaveBeenCalled();
    });

    it('拒绝（answers=null）→ 不执行（addMember 不调用）', async () => {
      allowMainWorker();
      mockBaseline();
      const getHook = captureHook();
      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
      });

      await getHook()!({ answers: null, actor: { type: 'user', id: 'u_1' } });

      expect(teamsService.addMember).not.toHaveBeenCalled();
      expect(tasksService.updateTeam).not.toHaveBeenCalled();
    });

    it('addMember 抛错 → 向上传播（不再吞掉任何任务终态 409）', async () => {
      allowMainWorker();
      mockBaseline();
      const getHook = captureHook();
      await service.teamAddMember(ctx, {
        taskId,
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
      });

      teamsService.addMember.mockRejectedValueOnce(
        new ConflictException({ code: 'TEAM_CONFLICT' }),
      );
      await expect(
        getHook()!({ answers: [['确认']], actor: { type: 'user', id: 'u_1' } }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tasksService.updateTeam).not.toHaveBeenCalled();
    });

    const allowTeamWorkerAs = (instanceId: string) => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_team_1',
        teamMemberId: instanceId,
      });
    };
    const mockTeamBaseline = () => {
      prisma.agent.findUnique.mockResolvedValue({
        id: 'a_developer',
        name: '开发者',
        role: 'developer',
      });
      prisma.teamMember.findFirst.mockResolvedValue(null);
      prisma.agentQuestion.findMany.mockResolvedValue([]);
    };

    it('团队维度（无任务）：teamId + selfInstanceId → 创建 team:<teamId> 作用域确认请求', async () => {
      allowTeamWorkerAs(mainInstanceId);
      mockTeamBaseline();
      const getHook = captureHook();

      const result = await service.teamAddMember(ctx, {
        teamId: 'tm_1',
        selfInstanceId: mainInstanceId,
        agentId: 'a_developer',
        alias: '开发者-2',
      });

      expect(questionsService.createForPlatform).toHaveBeenCalledWith(
        '',
        {
          question: '申请将 开发者（别名 开发者-2）加入团队，是否确认？',
          header: '团队增员确认',
          options: ['确认', '拒绝'],
        },
        expect.objectContaining({
          agentId: 'a_developer',
          teamId: 'tm_1',
          requesterInstanceId: mainInstanceId,
          onResolved: expect.any(Function),
        }),
      );
      expect(result).toEqual({
        requestId: 'que_platform_0000000001',
        taskId: 'team:tm_1',
        agentId: 'a_developer',
        alias: '开发者-2',
      });

      await getHook()!({
        answers: [['确认']],
        actor: { type: 'user', id: 'u_1' },
      });

      expect(teamsService.addMember).toHaveBeenCalledWith('tm_1', {
        agentId: 'a_developer',
        alias: '开发者-2',
      });
      expect(tasksService.updateTeam).not.toHaveBeenCalled();
    });

    it('团队维度：重复加入（已在团队）→ 400 AGENT_ALREADY_IN_TEAM（不创建确认请求）', async () => {
      allowTeamWorkerAs(mainInstanceId);
      mockTeamBaseline();
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_existing' });
      await expectCode(
        service.teamAddMember(ctx, {
          teamId: 'tm_1',
          selfInstanceId: mainInstanceId,
          agentId: 'a_developer',
        }),
        BadRequestException,
        PLATFORM_MCP_ERRORS.AGENT_ALREADY_IN_TEAM,
      );
      expect(questionsService.createForPlatform).not.toHaveBeenCalled();
    });

    it('团队维度：pending 重复申请 → 409 PENDING_APPLICATION（按 team:<teamId> 作用域键查询）', async () => {
      allowTeamWorkerAs(mainInstanceId);
      mockTeamBaseline();
      prisma.agentQuestion.findMany.mockResolvedValue([
        {
          requestId: 'que_platform_0000000002',
          content: {
            source: 'platform',
            action: 'team_add_member',
            agentId: 'a_developer',
          },
        },
      ]);
      await expectCode(
        service.teamAddMember(ctx, {
          teamId: 'tm_1',
          selfInstanceId: mainInstanceId,
          agentId: 'a_developer',
        }),
        ConflictException,
        PLATFORM_MCP_ERRORS.PENDING_APPLICATION,
      );
      expect(prisma.agentQuestion.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { taskId: 'team:tm_1', status: 'pending' },
        }),
      );
      expect(questionsService.createForPlatform).not.toHaveBeenCalled();
    });
  });

  describe('channel_send（通知渠道推送，T12）', () => {
    it('成功：解析当前任务上下文并调用 outboundDispatcher → 返回已发送文本，不抛异常', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      // channel_send 改为按 worker 会话列表判定歧义（2026-11-17）
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'nc_0000000001',
        text: 'hello world',
      });

      // 第四参为解析出的作用域（团队级渠道绑定；无任务时由团队兜底）
      expect(outboundDispatcher.sendToChannelByIdOrName).toHaveBeenCalledWith(
        taskId,
        'nc_0000000001',
        { kind: 'markdown', text: 'hello world' },
        { teamId: null },
      );
      expect(result).toEqual({
        content: [
          { type: 'text', text: '已发送至渠道 nc_0000000001: hello world' },
        ],
        isError: false,
      });
    });

    it('成功：长文本截断预览 100 字符', async () => {
      const longText = 'a'.repeat(150);
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      // channel_send 改为按 worker 会话列表判定歧义（2026-11-17）
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'my-webhook',
        text: longText,
      });

      expect(result.content[0].text).toBe(
        `已发送至渠道 my-webhook: ${'a'.repeat(100)}`,
      );
      expect(result.isError).toBe(false);
    });

    it('失败：dispatcher 抛 channel not found → 返回 发送失败: xxx, isError true, 不抛异常', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      // channel_send 改为按 worker 会话列表判定歧义（2026-11-17）
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockRejectedValue(
        new NotFoundException('channel not found: missing'),
      );

      const result = await service.channelSend(ctx, {
        target: 'missing',
        text: 'hi',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/发送失败:.*channel not found/);
    });

    it('失败：direction 不支持 outbound → 返回 发送失败: channel direction does not support outbound', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      // channel_send 改为按 worker 会话列表判定歧义（2026-11-17）
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockRejectedValue(
        new ForbiddenException('channel direction does not support outbound'),
      );

      const result = await service.channelSend(ctx, {
        target: 'nc_in_only',
        text: 'hi',
      });

      expect(result.content[0].text).toBe(
        '发送失败: channel direction does not support outbound',
      );
      expect(result.isError).toBe(true);
    });

    it('失败：project 隔离 Forbidden → 返回 发送失败, 不抛异常', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      // channel_send 改为按 worker 会话列表判定歧义（2026-11-17）
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockRejectedValue(
        new ForbiddenException('channel project mismatch'),
      );

      const result = await service.channelSend(ctx, {
        target: 'nc_other',
        text: 'hi',
      });

      expect(result.content[0].text).toMatch(
        /发送失败:.*channel project mismatch/,
      );
      expect(result.isError).toBe(true);
    });

    it('text 越界 (>4000) → 返回发送失败, 不调用 dispatcher', async () => {
      const long = 'x'.repeat(4001);
      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        text: long,
      });

      expect(result.content[0].text).toMatch(/发送失败:.*4000/);
      expect(result.isError).toBe(true);
      expect(outboundDispatcher.sendToChannelByIdOrName).not.toHaveBeenCalled();
    });

    it('msgtype=markdown_v2 → dispatcher 收到 markdown_v2（表格可渲染）', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        msgtype: 'markdown_v2',
        text: '| a | b |\n| - | - |\n| 1 | 2 |',
      });

      expect(outboundDispatcher.sendToChannelByIdOrName).toHaveBeenCalledWith(
        taskId,
        'nc_1',
        { kind: 'markdown_v2', text: '| a | b |\n| - | - |\n| 1 | 2 |' },
        { teamId: null },
      );
      expect(result.isError).toBe(false);
    });

    it('msgtype=image + media=/uploads/... → 读字节并传 media（base64 由适配器做）', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('png-bytes'));

      try {
        const result = await service.channelSend(ctx, {
          target: 'nc_1',
          msgtype: 'image',
          media: '/uploads/chart.png',
        });

        expect(outboundDispatcher.sendToChannelByIdOrName).toHaveBeenCalledWith(
          taskId,
          'nc_1',
          {
            kind: 'image',
            text: '',
            media: { buffer: Buffer.from('png-bytes'), filename: 'chart.png' },
          },
          { teamId: null },
        );
        expect(result.isError).toBe(false);
      } finally {
        fsReadSpy.mockRestore();
      }
    });

    it('msgtype=file + media=worker 绝对路径 → 经 worker 拉取文件', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: null, teamMemberId: senderInstanceId },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} } as any);
      workerClient.fetchFile.mockResolvedValue(Buffer.from('docx-bytes'));
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        msgtype: 'file',
        media: '/tmp/opencode/report.docx',
      });

      expect(workerClient.fetchFile).toHaveBeenCalledWith(
        expect.anything(),
        '/tmp/opencode/report.docx',
      );
      expect(outboundDispatcher.sendToChannelByIdOrName).toHaveBeenCalledWith(
        taskId,
        'nc_1',
        expect.objectContaining({
          kind: 'file',
          media: {
            buffer: Buffer.from('docx-bytes'),
            filename: 'report.docx',
          },
        }),
        { teamId: null },
      );
      expect(result.isError).toBe(false);
    });

    it('msgtype=image 缺 media → 明确报错，不调用 dispatcher', async () => {
      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        msgtype: 'image',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('image 需要 media');
      expect(outboundDispatcher.sendToChannelByIdOrName).not.toHaveBeenCalled();
    });

    it('无法解析任务上下文（无 session）→ 返回发送失败', async () => {
      prisma.session.findFirst.mockResolvedValueOnce(null);

      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        text: 'hi',
      });

      expect(result.content[0].text).toMatch(
        /发送失败:.*无法解析当前任务上下文/,
      );
      expect(result.isError).toBe(true);
      expect(outboundDispatcher.sendToChannelByIdOrName).not.toHaveBeenCalled();
    });

    // 缺陷 2：channel_send 报错文案误导 —— 「渠道未绑定」与「渠道名不存在」此前
    // 被笼统报成「无法解析当前任务上下文」，模型无从判断该去查任务上下文还是渠道绑定。
    it('失败：团队未绑定任何通知渠道 → 报错点名「未绑定」且不再提任务上下文', async () => {
      prisma.session.findMany.mockResolvedValue([
        {
          id: 's_1',
          taskId: null,
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
        },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockRejectedValue(
        new NotificationChannelNotBoundError('tm_1', []),
      );

      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        text: 'hi',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('未绑定任何通知渠道');
      expect(result.content[0].text).not.toContain('无法解析当前任务上下文');
    });

    it('失败：渠道名不存在 → 报错与「未绑定」不同，且列出该团队可用渠道', async () => {
      prisma.session.findMany.mockResolvedValue([
        {
          id: 's_1',
          taskId: null,
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
        },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockRejectedValue(
        new NotificationChannelNotFoundError('tm_1', 'nope', [
          'nc_1(运维群)',
          'nc_2(告警群)',
        ]),
      );

      const result = await service.channelSend(ctx, {
        target: 'nope',
        text: 'hi',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('不存在或未绑定');
      expect(result.content[0].text).toContain('nc_1(运维群)');
      expect(result.content[0].text).toContain('nc_2(告警群)');
      expect(result.content[0].text).not.toContain('无法解析当前任务上下文');
      expect(result.content[0].text).not.toContain('未绑定任何通知渠道');
    });

    /**
     * 回归（2026-11-17 agent 实测）：channel_send 原先 schema 里**没有任何身份字段**，
     * 多会话 worker 上服务端判不出调用方 → 403 且 agent 无处可传（无解）。
     */
    it('多会话 worker 且未传 selfSessionId → 明确报错要求指定会话（不再让 agent 无解）', async () => {
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', taskId, teamId: 'tm_1', teamMemberId: senderInstanceId },
        { id: 's_2', taskId: null, teamId: 'tm_2', teamMemberId: 'tmm_other' },
      ]);

      const result = await service.channelSend(ctx, {
        target: 'nc_0000000001',
        text: 'hello',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('多个会话');
      expect(result.content[0].text).toContain('selfSessionId');
      expect(outboundDispatcher.sendToChannelByIdOrName).not.toHaveBeenCalled();
    });

    it('传 selfSessionId → 精确取该会话的任务上下文（不猜最近会话）', async () => {
      // 归属校验需要任务所属团队
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' } as any);
      prisma.session.findFirst.mockResolvedValue({
        taskId,
        teamId: null,
        memberId: 'mbr_sender',
      });
      prisma.session.findMany.mockResolvedValue([
        { id: 's_1', teamMemberId: senderInstanceId },
      ]);
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'nc_0000000001',
        text: 'hello',
        selfSessionId: 's_specific',
      });

      expect(prisma.session.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 's_specific' } }),
      );
      expect(result.isError).toBe(false);
    });

    it('成功：团队会话（无任务）→ 按团队作用域发送，不再要求任务上下文', async () => {
      prisma.session.findMany.mockResolvedValue([
        {
          id: 's_1',
          taskId: null,
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
        },
      ]);
      prisma.session.findFirst.mockResolvedValueOnce({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
      });
      outboundDispatcher.sendToChannelByIdOrName.mockResolvedValue(undefined);

      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        text: 'hello',
      });

      expect(outboundDispatcher.sendToChannelByIdOrName).toHaveBeenCalledWith(
        null,
        'nc_1',
        { kind: 'markdown', text: 'hello' },
        { teamId: 'tm_1' },
      );
      expect(result.isError).toBe(false);
      expect(result.content[0].text).toContain('已发送至渠道 nc_1');
    });

    it('未提供 outboundDispatcher → 返回 发送失败: 出站分发器未就绪', async () => {
      (
        service as unknown as { outboundDispatcher: unknown }
      ).outboundDispatcher = null as unknown as NotificationDispatcherService;
      const result = await service.channelSend(ctx, {
        target: 'nc_1',
        text: 'hi',
      });
      expect(result.content[0].text).toMatch(/发送失败:.*出站分发器未就绪/);
      (
        service as unknown as { outboundDispatcher: unknown }
      ).outboundDispatcher =
        outboundDispatcher as unknown as NotificationDispatcherService;
    });
  });

  describe('tools/list 包含 channel_send', () => {
    it('snapshot includes channel_send', async () => {
      const tools = buildPlatformMcpTools(service);
      const names = tools.map((t) => t.name);
      expect(names).toContain('channel_send');
      expect(names).toEqual(
        expect.arrayContaining([
          'chat_history',
          'group_post',
          'notify_agent',
          'channel_send',
        ]),
      );
      const channelSendTool = tools.find((t) => t.name === 'channel_send')!;
      expect(channelSendTool.description).toMatch(/notification channel/);
      const schema = channelSendTool.inputSchema as unknown as {
        safeParse: (v: unknown) => { success: boolean };
      };
      expect(schema.safeParse({ target: 'nc_1', text: 'hi' }).success).toBe(
        true,
      );
      expect(
        schema.safeParse({ target: 'nc_1', text: 'x'.repeat(4001) }).success,
      ).toBe(false);
      expect(schema.safeParse({ target: 'nc_1' }).success).toBe(false);
    });
  });

  describe('team-free-chat todo-4：双上下文解析矩阵（chat_history）', () => {
    it('taskId only → 任务维度（session 按任务归属团队归属）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);

      const result = await service.chatHistory(ctx, { taskId });

      expect(result).toEqual({
        items: [],
        truncated: false,
        total: 0,
        nextBeforeId: null,
      });
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
    });

    it('teamId only → 团队维度（session 按 teamId 归属 + 团队群聊）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_1',
      });
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);

      const result = await service.chatHistory(ctx, { teamId: 'tm_1' });

      expect(result).toEqual({
        items: [],
        truncated: false,
        total: 0,
        nextBeforeId: null,
      });
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ teamId: 'tm_1' }),
        }),
      );
    });

    it('双传 → taskId 优先（只走任务维度，不查团队维度）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);

      await service.chatHistory(ctx, { taskId, teamId: 'tm_1' });

      // 双传时走任务维度：resolveCallerSeat 按 worker 会话推断身份（不再查 (teamId,workerId)）
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
    });

    it('双空 → 干净 400 该工具需要任务上下文（非 500）', async () => {
      const err = await service
        .chatHistory(ctx, {} as unknown as { taskId: string })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toContain('该工具需要任务上下文');
      expect(prisma.session.findFirst).not.toHaveBeenCalled();
    });

    it('tm_ 前缀 taskId → 干净 400 指引传 teamId（非 403，不查会话）', async () => {
      const err = await service
        .chatHistory(ctx, { taskId: 'tm_0000000001' })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toContain('团队会话请传 teamId');
      expect(prisma.session.findFirst).not.toHaveBeenCalled();
    });

    it('tm_ 前缀 taskId + 合法 teamId 同传 → 仍 400（守卫先于 taskId 优先分支）', async () => {
      const err = await service
        .chatHistory(ctx, { taskId: 'tm_0000000001', teamId: 'tm_1' })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toContain('团队会话请传 teamId');
      expect(prisma.session.findFirst).not.toHaveBeenCalled();
    });

    it('t_ 前缀 taskId 不受 tm_ 守卫影响（正常走任务维度）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({ id: channelId });
      prisma.message.findMany.mockResolvedValue([]);
      prisma.message.count.mockResolvedValue(0);

      const result = await service.chatHistory(ctx, { taskId });

      expect(result).toEqual({
        items: [],
        truncated: false,
        total: 0,
        nextBeforeId: null,
      });
      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workerId }),
        }),
      );
    });

    it('团队维度归属不匹配 → 403（维度间无回退）', async () => {
      prisma.session.findFirst.mockResolvedValue(null);
      prisma.teamMember.findFirst.mockResolvedValue(null);
      prisma.session.findMany.mockResolvedValue([]);

      await expectCode(
        service.chatHistory(ctx, { teamId: 'tm_other' }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
    });
  });

  describe('team-free-chat todo-4：task_create 团队归属', () => {
    it('非主实例（任务维度）不再被身份门拒绝 → 触达 createByAgent（原 403 已移除）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('longRunning=true → 透传 true 给 createByAgent', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '长时任务',
        longRunning: true,
      });

      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ longRunning: true }),
      );
    });

    it('longRunning=false → 透传 false（非 undefined，落库取默认口径）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '普通任务',
        longRunning: false,
      });

      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ longRunning: false }),
      );
    });

    it('省略 longRunning → 收敛为 false（与库 default(false) 一致）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '普通任务',
      });

      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ longRunning: false }),
      );
    });

    it('longRunning 传字符串 "yes" → 不抛异常，收敛为 false（agent 入口无 DTO 校验兜底）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const err = await service
        .taskCreate(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          title: '脏类型任务',
          longRunning: 'yes' as unknown as boolean,
        })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeNull();
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ longRunning: false }),
      );
    });

    it('任务归属团队主成员 → 成功，teamId 取任务所属团队', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: senderInstanceId,
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: senderInstanceId,
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        senderInstanceId,
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('任务归属团队主成员已设 → 绑定成员放行（不再死锁）', async () => {
      allowWorkerAs('tmm_main');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_main',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.team.findUnique).not.toHaveBeenCalled();
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_main',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('任务归属团队主成员已设 → 非绑定成员不再被拒（触达 createByAgent）', async () => {
      allowWorkerAs('tmm_other');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_other',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('任务归属团队主成员缺省 → 首位成员回退放行', async () => {
      allowWorkerAs('tmm_first');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_first',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_first',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('任务归属团队主成员缺省 → 非首位不再被拒（触达 createByAgent）', async () => {
      allowWorkerAs('tmm_other');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_other',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('团队维度主成员 → 成功，直调 createByAgent（归属即团队）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_main',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: 'tmm_main',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_main',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_main',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('非主成员（团队维度）不再被身份门拒绝 → 触达 createByAgent', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: 'tmm_main',
      });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_other',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('绑定缺省 + 首位成员（seq 升序回退）→ 放行，不再死锁', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_first',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_first',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_first',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('绑定缺省 + 非首位成员不再做回退解析 → 触达 createByAgent', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalledWith(
        'tmm_other',
        expect.objectContaining({ teamId: 'tm_1', title: '新任务' }),
      );
    });

    it('绑定缺省 + 空名册 → 放行（不再解析主成员，失败面消失）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue(null);
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalled();
    });

    it('绑定缺省 + 回退查询失败不再影响放行（不再调用回退查询）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockRejectedValue(new Error('db down'));
      tasksService.createByAgent.mockResolvedValue({ id: 't_new' });

      const result = await service.taskCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        title: '新任务',
      });

      expect(result).toEqual({ id: 't_new' });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(tasksService.createByAgent).toHaveBeenCalled();
    });
  });

  describe('team-free-chat todo-4：delivery 工具缺 taskId', () => {
    it('delivery 工具缺 taskId → 干净 400 该工具需要任务上下文', async () => {
      const err = await service
        .taskContext(ctx, { taskId: undefined as unknown as string })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toContain('该工具需要任务上下文');
    });
  });

  describe('team-free-chat todo-4：tools/list 新工具与更新 schema', () => {
    it('包含 task_create；selfInstanceId/title 必填', () => {
      const tools = buildPlatformMcpTools(service);
      const names = tools.map((t) => t.name);
      expect(names).toContain('task_create');
      expect(names).not.toContain('my_projects');
      const taskCreate = tools.find((t) => t.name === 'task_create')!;
      const schema = taskCreate.inputSchema as unknown as {
        safeParse: (v: unknown) => { success: boolean };
      };
      expect(
        schema.safeParse({
          selfInstanceId: 'tmm_1',
          title: 't',
          teamId: 'tm_1',
        }).success,
      ).toBe(true);
      expect(
        schema.safeParse({
          selfInstanceId: 'tmm_1',
          teamId: 'tm_1',
        }).success,
      ).toBe(false);
    });

    it('task_create schema 含 longRunning 可选 boolean（缺省过 parse，字符串不过 parse）', () => {
      const tools = buildPlatformMcpTools(service);
      const taskCreate = tools.find((t) => t.name === 'task_create')!;
      const schema = taskCreate.inputSchema as unknown as {
        safeParse: (v: unknown) => { success: boolean };
      };
      const base = { selfInstanceId: 'tmm_1', title: 't' };
      expect(schema.safeParse(base).success).toBe(true);
      expect(schema.safeParse({ ...base, longRunning: true }).success).toBe(
        true,
      );
      expect(schema.safeParse({ ...base, longRunning: false }).success).toBe(
        true,
      );
      expect(schema.safeParse({ ...base, longRunning: 'yes' }).success).toBe(
        false,
      );
    });

    it('5 工具接受 teamId-only，双空亦通过 parse（回填由服务端会话完成）', () => {
      const tools = buildPlatformMcpTools(service);
      for (const name of [
        'chat_history',
        'group_post',
        'notify_agent',
        'memory',
      ]) {
        const tool = tools.find((t) => t.name === name)!;
        const schema = tool.inputSchema as unknown as {
          safeParse: (v: unknown) => { success: boolean };
        };
        const base =
          name === 'chat_history'
            ? {}
            : name === 'group_post' || name === 'notify_agent'
              ? {
                  selfInstanceId: 'tmm_1',
                  content: 'hi',
                  ...(name === 'notify_agent'
                    ? { targetInstanceId: 'tmm_2' }
                    : {}),
                }
              : name === 'memory'
                ? {
                    action: 'save',
                    selfInstanceId: 'tmm_1',
                    level: 'global',
                    content: 'x',
                  }
                : {};
        expect(schema.safeParse({ ...base, teamId: 'tm_1' }).success).toBe(
          true,
        );
        expect(schema.safeParse(base).success).toBe(true);
      }
    });

    it('notify_agent input schema 接受可选 issueId（缺省/传值均合法）', () => {
      const tools = buildPlatformMcpTools(service);
      const tool = tools.find((t) => t.name === 'notify_agent')!;
      const schema = tool.inputSchema as unknown as {
        safeParse: (v: unknown) => { success: boolean };
      };
      const base = {
        selfInstanceId: 'tmm_1',
        content: 'hi',
        targetInstanceId: 'tmm_2',
        teamId: 'tm_1',
      };
      expect(schema.safeParse(base).success).toBe(true);
      expect(
        schema.safeParse({ ...base, issueId: 'is_0000000001' }).success,
      ).toBe(true);
    });

    it('notify_agent force 字符串 "true" 宽容 coercion（fail-closed）', () => {
      const tools = buildPlatformMcpTools(service);
      const tool = tools.find((t) => t.name === 'notify_agent')!;
      const schema = tool.inputSchema as unknown as {
        safeParse: (v: unknown) => {
          success: boolean;
          data?: { force?: boolean };
        };
      };
      const base = {
        selfInstanceId: 'tmm_1',
        content: 'hi',
        targetInstanceId: 'tmm_2',
        teamId: 'tm_1',
      };
      expect(schema.safeParse({ ...base, force: true }).data?.force).toBe(true);
      expect(schema.safeParse({ ...base, force: 'true' }).data?.force).toBe(
        true,
      );
      expect(schema.safeParse({ ...base, force: 'false' }).data?.force).toBe(
        false,
      );
      expect(schema.safeParse({ ...base, force: 1 }).data?.force).toBe(false);
      expect(schema.safeParse({ ...base, force: 'yes' }).data?.force).toBe(
        false,
      );
      expect(schema.safeParse(base).data?.force).toBeUndefined();
    });
  });

  describe('learning-mode P2：skill_create 归属与文件创建', () => {
    const skillContent =
      '---\nname: git-ops\ndescription: Git ops\n---\n# Git Ops\nbody\n';
    const skillArgs = {
      taskId,
      selfInstanceId: senderInstanceId,
      name: 'git-ops',
      content: skillContent,
    };
    const allowMainTask = () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: senderInstanceId,
      });
    };

    it('任务归属团队主成员 → 成功，file 适配合成后调 SkillsService.create', async () => {
      allowMainTask();
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, { ...skillArgs });

      expect(result).toMatchObject({ name: 'git-ops', enabled: false });
      expect(skillsService.create).toHaveBeenCalledWith({
        frontmatter: expect.objectContaining({ name: 'git-ops' }),
        content: skillContent,
        file: {
          originalname: 'git-ops.md',
          size: Buffer.byteLength(skillContent, 'utf8'),
          mimetype: 'text/markdown',
          buffer: expect.any(Buffer),
        },
      });
    });

    it('团队维度主成员 → 成功', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_main',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: 'tmm_main',
      });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_main',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('非主实例（任务维度）不再被身份门拒绝 → 触达 create（原 403 已移除）', async () => {
      allowWorker();
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, { ...skillArgs });

      expect(result).toMatchObject({ name: 'git-ops' });
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('任务归属团队主成员已设 → 绑定成员放行（不再死锁）', async () => {
      allowWorkerAs('tmm_main');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_main',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(prisma.team.findUnique).not.toHaveBeenCalled();
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('任务归属团队主成员已设 → 非绑定成员不再被拒（触达 create）', async () => {
      allowWorkerAs('tmm_other');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_other',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('任务归属团队主成员缺省 → 首位成员回退放行', async () => {
      allowWorkerAs('tmm_first');
      prisma.task.findUnique.mockResolvedValue({
        id: taskId,
        teamId: 'tm_1',
      });
      prisma.team.findUnique.mockResolvedValue({ mainAgentMemberId: null });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        taskId,
        selfInstanceId: 'tmm_first',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('非主成员（团队维度）不再被身份门拒绝 → 触达 create', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: 'tmm_main',
      });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('绑定缺省 + 首位成员 → 放行且不做回退解析', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_first',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_first',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('绑定缺省 + 非首位成员 → 放行（不再回退解析 / 不再 403）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue({ id: 'tmm_first' });
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('绑定缺省 + 空名册 → 放行（不再有“未设置”403）', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_t',
        teamMemberId: 'tmm_other',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        mainAgentMemberId: null,
      });
      prisma.teamMember.findFirst.mockResolvedValue(null);
      skillsService.create.mockResolvedValue({
        id: 'sk_0000000001',
        name: 'git-ops',
        enabled: false,
      });

      const result = await service.skillCreate(ctx, {
        teamId: 'tm_1',
        selfInstanceId: 'tmm_other',
        name: 'git-ops',
        content: skillContent,
      });

      expect(result).toMatchObject({ enabled: false });
      expect(prisma.teamMember.findFirst).not.toHaveBeenCalled();
      expect(skillsService.create).toHaveBeenCalledTimes(1);
    });

    it('冒充（selfInstanceId 非会话成员）→ 403，不触达 create', async () => {
      denyWorker();

      await expectCode(
        service.skillCreate(ctx, { ...skillArgs }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(skillsService.create).not.toHaveBeenCalled();
    });

    it('frontmatter 非法 → 400 SKILL_FRONTMATTER_INVALID（parse 先行）', async () => {
      allowMainTask();

      await expectCode(
        service.skillCreate(ctx, { ...skillArgs, content: 'no frontmatter' }),
        BadRequestException,
        SKILL_ERRORS.SKILL_FRONTMATTER_INVALID,
      );
      expect(skillsService.create).not.toHaveBeenCalled();
    });

    it('name 重复 → 409 SKILL_NAME_EXISTS（SkillsService.create 透传）', async () => {
      allowMainTask();
      skillsService.create.mockRejectedValue(
        new ConflictException({
          code: SKILL_ERRORS.SKILL_NAME_EXISTS,
          message: '技能名 git-ops 已存在',
        }),
      );

      await expectCode(
        service.skillCreate(ctx, { ...skillArgs }),
        ConflictException,
        SKILL_ERRORS.SKILL_NAME_EXISTS,
      );
    });

    it('全文超 100KB → 400，不触达 create', async () => {
      allowMainTask();

      const err = await service
        .skillCreate(ctx, {
          ...skillArgs,
          content: 'x'.repeat(100 * 1024 + 1),
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toContain('100KB');
      expect(skillsService.create).not.toHaveBeenCalled();
    });

    it('tools/list 含 skill；create 时 name/content 必填', () => {
      const tools = buildPlatformMcpTools(service);
      const tool = tools.find((t) => t.name === 'skill')!;
      expect(tool).toBeDefined();
      const schema = tool.inputSchema as unknown as {
        safeParse: (v: unknown) => { success: boolean };
      };
      expect(
        schema.safeParse({
          action: 'create',
          taskId,
          selfInstanceId: senderInstanceId,
          name: 'git-ops',
          content: skillContent,
        }).success,
      ).toBe(true);
      expect(
        schema.safeParse({
          action: 'create',
          selfInstanceId: senderInstanceId,
          name: 'git-ops',
        }).success,
      ).toBe(false);
    });
  });

  describe('skill_list/get/update/delete（技能全生命周期 MCP 工具）', () => {
    it('list → SkillsService.findAll；get → findContent；delete → remove', async () => {
      skillsService.findAll.mockResolvedValue({
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
      });
      skillsService.findContent.mockResolvedValue({
        id: 'sk_1',
        name: 'git-ops',
        content: '# x',
      });
      skillsService.remove.mockResolvedValue({ id: 'sk_1', deleted: true });

      expect(
        await service.skillList(ctx, { name: 'git', page: 1, pageSize: 5 }),
      ).toMatchObject({ total: 0 });
      expect(skillsService.findAll).toHaveBeenCalledWith({
        name: 'git',
        page: 1,
        pageSize: 5,
      });
      expect(await service.skillGet(ctx, { id: 'sk_1' })).toMatchObject({
        id: 'sk_1',
      });
      expect(skillsService.findContent).toHaveBeenCalledWith('sk_1');
      expect(await service.skillDelete(ctx, { id: 'sk_1' })).toEqual({
        id: 'sk_1',
        deleted: true,
      });
      expect(skillsService.remove).toHaveBeenCalledWith('sk_1');
    });

    it('update → SkillsService.update；content 超 100KB 直接 400', async () => {
      skillsService.update.mockResolvedValue({ id: 'sk_1', name: 'new' });
      await service.skillUpdate(ctx, { id: 'sk_1', name: 'new' });
      expect(skillsService.update).toHaveBeenCalledWith('sk_1', {
        name: 'new',
      });

      await expect(
        service.skillUpdate(ctx, {
          id: 'sk_1',
          content: 'x'.repeat(100 * 1024 + 1),
        }),
      ).rejects.toThrow(BadRequestException);
      expect(skillsService.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('todo 10 保留检查锁定（retained server-side checks）', () => {
    const RETAINED_CHECKS = [
      {
        family: 'notify-self',
        code: PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'notify-non-main-to-non-main',
        code: PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'accept-archive-mcp-site',
        code: TASK_ERRORS.TASK_AGENT_COMPLETION_FORBIDDEN,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'accept-archive-service-site',
        code: TASK_ERRORS.TASK_AGENT_COMPLETION_FORBIDDEN,
        spec: 'server/src/tasks/tasks.service.spec.ts',
      },
      {
        family: 'global-memory-write-scope',
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'hook-cancel-owner-or-main',
        code: PLATFORM_MCP_ERRORS.FORBIDDEN,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'question-confirm-self-approval',
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
      {
        family: 'question-confirm-cross-task',
        code: QUESTION_CONFIRM_INTEGRITY_ERRORS.CROSS_TASK_FORBIDDEN,
        spec: 'server/src/platform-mcp/platform-mcp.service.spec.ts',
      },
    ] as const;

    it('保留检查注册表非空、族名互异、每条命名错误码且其锁定 spec 文件存在', () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      expect(RETAINED_CHECKS.length).toBe(8);
      expect(new Set(RETAINED_CHECKS.map((c) => c.family)).size).toBe(
        RETAINED_CHECKS.length,
      );
      for (const check of RETAINED_CHECKS) {
        expect(check.code.length).toBeGreaterThan(0);
        expect(fs.existsSync(path.join(repoRoot, check.spec))).toBe(true);
      }
    });

    it('notify_agent self-notify → 403 PLATFORM_MCP_NOTIFY_ROUTING_VIOLATION（不落库不触发）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: channelId,
      } as never);
      prisma.teamMember.findFirst.mockResolvedValue({
        agentId: 'a_sender',
        alias: null,
        agent: { id: 'a_sender', name: '发送者' },
      } as never);

      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: senderInstanceId,
          content: '自言自语',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    it('notify_agent 非主→非主 → 403 PLATFORM_MCP_NOTIFY_ROUTING_VIOLATION（不落库不广播不触发）', async () => {
      allowWorker();
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: channelId,
      } as never);
      prisma.teamMember.findFirst.mockResolvedValue({
        agentId: 'a_tester',
        alias: null,
        agent: { id: 'a_tester', name: '测试' },
      } as never);
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_main',
      } as never);

      await expectCode(
        service.notifyAgent(ctx, {
          taskId,
          targetInstanceId: 'tmm_tester',
          content: '请查看',
          selfInstanceId: senderInstanceId,
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.NOTIFY_ROUTING_VIOLATION,
      );
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(realtime.broadcast).not.toHaveBeenCalled();
      expect(workerDispatcher.dispatchAgentMention).not.toHaveBeenCalled();
    });

    // accept/archive 站点 2（TasksService.transitionByAgent）由 tasks.service.spec.ts 锁定。
    it.each([['accept'], ['archive']] as const)(
      'MCP taskTransition %s → 403 TASK_AGENT_COMPLETION_FORBIDDEN，不触达 transitionByAgent（站点 1）',
      async (action) => {
        await expectCode(
          service.taskTransition(ctx, {
            taskId,
            selfInstanceId: senderInstanceId,
            action,
          }),
          ForbiddenException,
          TASK_ERRORS.TASK_AGENT_COMPLETION_FORBIDDEN,
        );
        expect(tasksService.transitionByAgent).not.toHaveBeenCalled();
      },
    );

    it('memory_save level=global 非主成员 → 403 PLATFORM_MCP_FORBIDDEN，不落库', async () => {
      allowWorker();
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_other',
      } as never);

      await expectCode(
        service.memorySave(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          level: 'global',
          content: 'x',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.memory.create).not.toHaveBeenCalled();
    });

    it('memory_save 团队维度 level=global 非主成员 → 403 PLATFORM_MCP_FORBIDDEN，不落库', async () => {
      prisma.session.findFirst.mockResolvedValue({
        id: 's_team',
        teamMemberId: 'tmm_2',
      });
      prisma.team.findUnique.mockResolvedValue({
        id: 'tm_1',
        name: 'T1',
        mainAgentMemberId: 'tmm_main',
      } as never);

      await expectCode(
        service.memorySave(ctx, {
          teamId: 'tm_1',
          selfInstanceId: 'tmm_2',
          level: 'global',
          content: 'x',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.memory.create).not.toHaveBeenCalled();
    });

    it('memory_update global 行非主成员 → 403 PLATFORM_MCP_FORBIDDEN，不更新', async () => {
      allowWorker();
      prisma.memory.findUnique.mockResolvedValue({
        id: 'me_0000000001',
        level: 'global',
        taskId: null,
        teamId: null,
        content: '旧经验',
        description: '旧',
        tags: null,
        createdBy: 'tmm_other',
        deletedAt: null,
      } as never);
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_other',
      } as never);

      await expectCode(
        service.memoryUpdate(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          memoryId: 'me_0000000001',
          content: 'x',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(prisma.memory.update).not.toHaveBeenCalled();
    });

    it('hook_cancel 非所有者且非主 Agent → 403 PLATFORM_MCP_FORBIDDEN，不触达 cancelHook', async () => {
      allowWorker();
      prisma.hook.findUnique.mockResolvedValue({
        id: 'hks_0000000001',
        ownerInstanceId: 'tmm_owner',
        scopeType: 'task',
        scopeId: taskId,
        status: 'pending',
      } as never);
      prisma.team.findUnique.mockResolvedValue({
        mainAgentMemberId: 'tmm_other',
      } as never);

      await expectCode(
        service.hookCancel(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          hookId: 'hks_0000000001',
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(hookService.cancelHook).not.toHaveBeenCalled();
    });

    // question_confirm 的两条完整性校验（todo 2 新增）用真实 QuestionsService 执行，
    // 不 mock —— 证明实现本身拒绝，而非断言 mock 抛错。
    const realQuestions = (overrides: {
      taskId: string;
      sessionMemberId?: string | null;
    }) =>
      new QuestionsService(
        {
          task: {
            findUnique: jest
              .fn()
              .mockResolvedValue({ id: 't_0000000001', teamId: 'tm_1' }),
          },
          team: { findUnique: jest.fn().mockResolvedValue({ id: 'tm_1' }) },
          agentQuestion: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'aq_1',
              requestId: 'que_x',
              sessionId: 's_1',
              taskId: overrides.taskId,
              kind: 'question',
              status: 'pending',
            }),
          },
          session: {
            findUnique: jest
              .fn()
              .mockResolvedValue(
                overrides.sessionMemberId
                  ? { teamMemberId: overrides.sessionMemberId }
                  : null,
              ),
          },
        } as never,
        {} as never,
        {} as never,
        {} as never,
      );

    it('questionConfirm 跨任务请求 → 403 QUESTION_CROSS_TASK_FORBIDDEN（真实实现）', async () => {
      await expectCode(
        realQuestions({ taskId: 't_other' }).confirmByAgent({
          taskId: 't_0000000001',
          instanceId: 'tmm_main',
          requestId: 'que_x',
          kind: 'question',
          answers: [['确认']],
        }),
        ForbiddenException,
        QUESTION_CONFIRM_INTEGRITY_ERRORS.CROSS_TASK_FORBIDDEN,
      );
    });

    it('questionConfirm 发起者本人确认 → 403 QUESTION_SELF_CONFIRMATION_FORBIDDEN（真实实现）', async () => {
      await expectCode(
        realQuestions({
          taskId: 't_0000000001',
          sessionMemberId: 'tmm_self',
        }).confirmByAgent({
          taskId: 't_0000000001',
          instanceId: 'tmm_self',
          requestId: 'que_x',
          kind: 'question',
          answers: [['确认']],
        }),
        ForbiddenException,
        QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
      );
    });

    it('questionConfirm MCP 网关：完整性拒绝码原样向上传播（不降级为 warning），且先过归属校验', async () => {
      allowWorker();
      questionsService.confirmByAgent.mockRejectedValue(
        new ForbiddenException({
          code: QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
          message: '请求由本人发起，不可自行确认',
        }),
      );

      await expectCode(
        service.questionConfirm(ctx, {
          taskId,
          selfInstanceId: senderInstanceId,
          requestId: 'que_x',
          kind: 'question',
          answers: [['确认']],
        }),
        ForbiddenException,
        QUESTION_CONFIRM_INTEGRITY_ERRORS.SELF_CONFIRMATION_FORBIDDEN,
      );
      expect(questionsService.confirmByAgent).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, instanceId: senderInstanceId }),
      );
    });

    it('questionConfirm 团队维度：{ teamId } → confirmByAgent 以落库作用域键 taskId=team:<teamId> + 解析出的 callerId 确认', async () => {
      allowWorker();
      questionsService.confirmByAgent.mockResolvedValue({
        id: 'aq_1',
      } as never);

      await service.questionConfirm(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        requestId: 'que_x',
        kind: 'question',
        answers: [['确认']],
      });

      // 团队维度：作用域键还原为 `team:<teamId>`，instanceId 为 resolveExecContext 解析的
      // 调用方身份（团队会话成员），与 selfInstanceId 同源（防冒充已在校验内守住）。
      expect(questionsService.confirmByAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'team:tm_1',
          instanceId: senderInstanceId,
          requestId: 'que_x',
          kind: 'question',
        }),
      );
      // 团队维度不查任务表（任务维度专属）。
      expect(prisma.task.findUnique).not.toHaveBeenCalled();
    });

    it('questionConfirm 团队维度防冒充：selfInstanceId 与团队会话成员不一致 → 403，不触达 confirmByAgent', async () => {
      allowWorkerAs('tmm_other');

      await expectCode(
        service.questionConfirm(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          requestId: 'que_x',
          kind: 'question',
          answers: [['确认']],
        }),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(questionsService.confirmByAgent).not.toHaveBeenCalled();
    });
  });

  describe('wecom_reply 团队维度', () => {
    const globalWithAdapter = globalThis as typeof globalThis & {
      __wecomAdapter?: unknown;
    };
    const externalMessage = {
      id: 'm_external_1',
      content: { text: '[WeCom:Alice] hello' },
      createdAt: new Date(Date.now() - 1_000),
    };
    const arrangeTeamChannel = (
      contextSession: Record<string, unknown> = {
        id: 's_team_1',
        teamId: 'tm_1',
        teamMemberId: senderInstanceId,
        agentId: senderAgentId,
      },
      authSession: Record<string, unknown> = {
        id: 's_team_1',
        teamId: 'tm_1',
        teamMemberId: senderInstanceId,
        agentId: senderAgentId,
      },
    ) => {
      const adapter = {
        sendNewMessage: jest.fn().mockResolvedValue(true),
        sendFallbackMessage: jest.fn().mockResolvedValue(true),
        finishStream: jest.fn().mockResolvedValue(true),
        getStream: jest.fn().mockReturnValue({
          fromUserName: 'Alice',
          chattype: 'group',
        }),
        getPendingUser: jest.fn().mockReturnValue(undefined),
        getPendingOperatorForTask: jest.fn(),
        consumePendingOperatorForTask: jest.fn(),
      };
      globalWithAdapter.__wecomAdapter = adapter;
      prisma.session.findFirst.mockReset();
      prisma.session.findFirst
        .mockResolvedValueOnce(contextSession)
        .mockResolvedValue(authSession);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { messageChannelId: 'mc_team_1' },
      ]);
      prisma.messageChannel.findUnique.mockResolvedValue({
        id: 'mc_team_1',
        type: 'wecom_aibot',
      });
      // 区分查询维度：成员 DM 查询（where.memberId）默认无 DM，避免把成员私聊
      // 路径误命中到团队群频道 mock（2026-11-13 成员级渠道修复后新增查询）。
      prisma.chatChannel.findFirst.mockImplementation(
        async (query: { where?: { memberId?: unknown } }) =>
          query?.where?.memberId ? null : { id: 'c_team_1' },
      );
      prisma.message.findMany.mockResolvedValue([externalMessage]);
      prisma.message.findFirst.mockImplementation(
        async (query: { where?: { senderType?: unknown } }) =>
          query.where?.senderType === SENDER_TYPE.external
            ? externalMessage
            : null,
      );
      prisma.message.create.mockResolvedValue({
        id: 'm_team_1',
        channelId: 'c_team_1',
        taskId: null,
        senderType: SENDER_TYPE.agent,
        senderId: senderAgentId,
        senderInstanceId: senderInstanceId,
        content: { text: '@Alice hello', parts: [] },
        mentions: null,
        attachmentUrl: null,
        attachmentName: null,
        attachmentType: null,
        status: MESSAGE_STATUS.sent,
        createdAt: new Date('2026-09-24T03:01:00.000Z'),
      });
      prisma.teamMember.findFirst.mockResolvedValue({
        agentId: senderAgentId,
      });
      // 席位 → 成员映射（wecom_reply 成员级渠道探测用）
      prisma.teamMember.findUnique.mockResolvedValue({
        memberId: 'mbr_sender',
      });
      idGen.nextId.mockResolvedValue('m_team_1');
      return adapter;
    };

    afterEach(() => {
      delete globalWithAdapter.__wecomAdapter;
    });

    it('teamId 直传走 assertWorkerTeam、team_group 外部消息 stream 回退并镜像', async () => {
      const adapter = arrangeTeamChannel();

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result).toMatchObject({
        wecomSent: true,
        messageId: 'm_team_1',
        channelId: 'c_team_1',
      });
      expect(result.content[0].text).toContain('团队群聊');
      // 销账接线：企微发出后按「引用消息 id / 显式对象」清待答账本
      expect(externalQuestionsService.settleByReply).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: 'tm_1',
          responderInstanceId: senderInstanceId,
          text: 'hello',
          answeredMessageId: 'm_team_1',
        }),
      );
      expect(prisma.task.findUnique).not.toHaveBeenCalled();
      expect(prisma.session.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_1',
          workerId,
          teamMemberId: senderInstanceId,
        },
        select: { id: true, teamMemberId: true },
      });
      expect(prisma.teamMessageChannel.findMany).toHaveBeenCalledWith({
        where: { teamId: 'tm_1' },
        select: { messageChannelId: true },
      });
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_1',
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
        select: { id: true },
      });
      expect(adapter.getPendingOperatorForTask).not.toHaveBeenCalled();
      expect(adapter.getStream).toHaveBeenCalledWith('m_external_1');
      expect(adapter.finishStream).toHaveBeenCalledWith(
        'm_external_1',
        '@Alice hello',
      );
      expect(prisma.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            channelId: 'c_team_1',
            taskId: null,
          }),
        }),
      );
    });

    it('team_group 缺失时镜像路径懒创建团队频道', async () => {
      arrangeTeamChannel();
      prisma.chatChannel.findFirst.mockReset().mockResolvedValue(null);
      prisma.chatChannel.create.mockResolvedValue({ id: 'c_team_new' });
      idGen.nextId.mockImplementation(async (prefix: string) =>
        prefix === 'c' ? 'c_team_new' : 'm_team_new',
      );
      prisma.message.create.mockResolvedValue({
        id: 'm_team_new',
        channelId: 'c_team_new',
        taskId: null,
        senderType: SENDER_TYPE.agent,
        senderId: senderAgentId,
        senderInstanceId: senderInstanceId,
        content: { text: 'hello', parts: [] },
        mentions: null,
        attachmentUrl: null,
        attachmentName: null,
        attachmentType: null,
        status: MESSAGE_STATUS.sent,
        createdAt: new Date('2026-09-24T03:02:00.000Z'),
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.channelId).toBe('c_team_new');
      expect(prisma.chatChannel.create).toHaveBeenCalledWith({
        data: {
          id: 'c_team_new',
          type: CHANNEL_TYPE.team_group,
          teamId: 'tm_1',
          taskId: null,
        },
        select: { id: true },
      });
    });

    it('session 带 taskId 时 pending operator 按任务锚点 best-effort', async () => {
      const adapter = arrangeTeamChannel(
        {
          id: 's_task_1',
          taskId: 't_task_1',
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
        {
          id: 's_task_1',
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
      );
      adapter.getPendingOperatorForTask.mockReturnValue({
        fromUserName: 'Bob',
        chattype: 'single',
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.wecomSent).toBe(true);
      expect(adapter.getPendingOperatorForTask).toHaveBeenCalledWith(
        't_task_1',
      );
      expect(adapter.getStream).not.toHaveBeenCalled();
      expect(adapter.consumePendingOperatorForTask).toHaveBeenCalledWith(
        't_task_1',
      );
    });

    it('replyToUser 指定回复对象：即使更晚有他人发言也精确 @ 目标用户', async () => {
      const adapter = arrangeTeamChannel();
      const aliceMessage = {
        id: 'm_external_alice',
        content: { text: '[WeCom:Alice] hi' },
        createdAt: new Date(Date.now() - 5_000),
      };
      const bobMessage = {
        id: 'm_external_bob',
        content: { text: '[WeCom:Bob] hi' },
        createdAt: new Date(Date.now() - 1_000),
      };
      prisma.message.findMany.mockImplementation(
        async (query: { where?: { senderId?: string } }) =>
          query.where?.senderId === 'Alice'
            ? [aliceMessage]
            : [bobMessage, aliceMessage],
      );
      prisma.message.findFirst.mockImplementation(
        async (query: { where?: { senderType?: unknown } }) =>
          query.where?.senderType === SENDER_TYPE.external
            ? aliceMessage
            : null,
      );
      adapter.getStream.mockImplementation((id: string) =>
        id === 'm_external_alice'
          ? { fromUserName: 'Alice', chattype: 'group', channelId: 'mc_team_1' }
          : { fromUserName: 'Bob', chattype: 'group', channelId: 'mc_team_1' },
      );

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
        replyToUser: 'Alice',
      });

      expect(result.wecomSent).toBe(true);
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ senderId: 'Alice' }),
        }),
      );
      expect(adapter.getStream).toHaveBeenCalledWith('m_external_alice');
      expect(adapter.finishStream).toHaveBeenCalledWith(
        'm_external_alice',
        '@Alice hello',
      );
    });

    it('replyToUser 以 userid 传入时回落按活跃流身份匹配', async () => {
      const adapter = arrangeTeamChannel();
      prisma.message.findMany.mockImplementation(
        async (query: { where?: { senderId?: string } }) =>
          query.where?.senderId ? [] : [externalMessage],
      );
      adapter.getStream.mockImplementation((id: string) =>
        id === 'm_external_1'
          ? { fromUserId: 'w_alice', fromUserName: 'Alice', chattype: 'group' }
          : undefined,
      );

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
        replyToUser: 'w_alice',
      });

      expect(result.wecomSent).toBe(true);
      expect(adapter.finishStream).toHaveBeenCalledWith(
        'm_external_1',
        '@Alice hello',
      );
    });

    /**
     * 成员级渠道绑定（2026-11-13 用户反馈）：入站渠道可绑定到成员，消息直达
     * 成员私聊。回复路径必须认这份绑定，否则出现「消息进得来、回不出去」。
     */
    /**
     * 成员私聊场景的入站消息定位（2026-11-13 用户反馈）：
     * 带 replyToUser 精确回复时，消息在**成员 DM** 里而不在团队群聊，
     * 旧实现只查群聊 → 定位不到 → 中止；同一句回复去掉 replyToUser 反而能发。
     */
    it('成员私聊里的入站消息：带 replyToUser 也能定位并回复成功', async () => {
      const adapter = arrangeTeamChannel();
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);
      prisma.memberMessageChannel.findMany.mockResolvedValue([
        { messageChannelId: 'mc_member_1' },
      ]);
      prisma.messageChannel.findUnique.mockResolvedValue({
        id: 'mc_member_1',
        type: 'wecom_aibot',
      });
      // 该成员有 DM 频道
      prisma.chatChannel.findFirst.mockImplementation(
        async (query: { where?: { memberId?: unknown } }) =>
          query?.where?.memberId ? { id: 'c_dm_sender' } : { id: 'c_team_1' },
      );
      // 只有 **DM 频道**里有这条外部消息（群聊里没有）——否则即使不查 DM
      // 也能从群聊查到，用例就测不出「成员私聊定位」这条分支。
      prisma.message.findMany.mockImplementation(
        async (query: { where?: { channelId?: string } }) =>
          query?.where?.channelId === 'c_dm_sender'
            ? [{ ...externalMessage, channelId: 'c_dm_sender' }]
            : [],
      );

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: '精准回复',
        replyToUser: 'Long',
      });

      expect(result.isError).toBeFalsy();
      expect(result.wecomSent).toBe(true);
      // 确认查的是成员 DM 频道（而不是只查群聊）
      const dmQueries = prisma.message.findMany.mock.calls.filter(
        (c: any[]) => c[0]?.where?.channelId === 'c_dm_sender',
      );
      expect(dmQueries.length).toBeGreaterThan(0);
    });

    /**
     * 2026-11-16 用户纠正：`chattype` 是**企微侧**会话类型（私聊机器人 / 群内 @），
     * 无法区分「vteam 平台私聊」。企微渠道的消息本身就落在团队群聊，其回复也必须
     * 出现在群里（否则群里只有用户提问、没有 agent 答复）。
     * 故镜像**恒开**，不再按 chattype 跳过。
     */
    it('企微私聊来源（chattype=single）→ 回复照常镜像到团队群聊', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: 'Long',
        chattype: 'single',
      });
      prisma.message.create.mockClear();

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: '私聊回复',
        replyToUser: 'Long',
      });

      expect(result.wecomSent).toBe(true);
      const groupCreates = prisma.message.create.mock.calls.filter(
        (c: any[]) => c[0]?.data?.channelId === 'c_team_1',
      );
      expect(groupCreates.length).toBeGreaterThan(0);
      // 返回体应带 messageId/channelId（镜像成功）
      expect(result.messageId).toBeDefined();
      expect(result.channelId).toBe('c_team_1');
    });

    /**
     * 2026-11-16 用户误判：私聊送达正常，但工具返回「群聊同步失败」且无 messageId/channelId，
     * 据此怀疑群聊落库坏了（实际按来源策略跳过镜像）。文案必须如实说明是策略，不是失败。
     */
    it('企微私聊来源 → 文案如实为「并同步到团队群聊」，不出现「失败」', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: 'Long',
        chattype: 'single',
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: '私聊回复',
        replyToUser: 'Long',
      });

      const text = String(result.content?.[0]?.text ?? '');
      expect(result.wecomSent).toBe(true);
      expect(text).toContain('并同步到团队群聊');
      expect(text).not.toContain('失败');
    });

    it('企微群聊来源 → 仍镜像到团队群聊（既有语义不变）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: 'Long',
        chattype: 'group',
      });
      prisma.message.create.mockClear();

      await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: '群聊回复',
        replyToUser: 'Long',
      });

      const groupCreates = prisma.message.create.mock.calls.filter(
        (c: any[]) => c[0]?.data?.channelId === 'c_team_1',
      );
      expect(groupCreates.length).toBeGreaterThan(0);
    });

    it('团队未绑定但成员绑定了企微渠道 → 用成员渠道回复成功', async () => {
      arrangeTeamChannel();
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);
      prisma.memberMessageChannel.findMany.mockResolvedValue([
        { messageChannelId: 'mc_member_1' },
      ]);
      prisma.messageChannel.findUnique.mockResolvedValue({
        id: 'mc_member_1',
        type: 'wecom_aibot',
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hi from member channel',
        replyToUser: 'w_alice',
      });

      expect(prisma.memberMessageChannel.findMany).toHaveBeenCalledWith({
        where: { memberId: 'mbr_sender' },
        select: { messageChannelId: true },
      });
      expect(result.isError).toBeFalsy();
      expect(result.wecomSent).toBe(true);
    });

    it('当前团队未绑定企微渠道时返回既有未绑定文案', async () => {
      arrangeTeamChannel();
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.content[0].text).toBe(
        '发送失败: 当前团队与成员均未绑定企业微信渠道（可在「集成」或成员编辑里绑定）',
      );
      expect(prisma.messageChannel.findUnique).not.toHaveBeenCalled();
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    /**
     * 同一 team 绑定多个企微机器人时，回复必须回到用户当初发言的那个机器人。
     * 取首个绑定会把回信发到用户根本没发言的群里。
     */
    it('团队绑定多个企微渠道时，回复路由到用户实际发言的渠道', async () => {
      const adapter = arrangeTeamChannel();
      // finishStream 走 stream 内部 channel（隐式），失败后落到显式吃 channelId 的
      // sendNewMessage，便于断言路由结果
      adapter.finishStream.mockResolvedValue(false);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { messageChannelId: 'mc_a' },
        { messageChannelId: 'mc_b' },
      ]);
      prisma.messageChannel.findUnique.mockImplementation(
        async (query: { where?: { id?: string } }) =>
          query.where?.id === 'mc_b'
            ? { id: 'mc_b', type: 'wecom_aibot' }
            : { id: 'mc_a', type: 'wecom_aibot' },
      );
      adapter.getStream.mockReturnValue({
        fromUserName: 'Alice',
        chattype: 'group',
        channelId: 'mc_b',
      });

      await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(adapter.sendNewMessage).toHaveBeenCalledWith(
        'mc_b',
        expect.any(String),
        undefined,
      );
      expect(adapter.sendNewMessage).not.toHaveBeenCalledWith(
        'mc_a',
        expect.any(String),
        undefined,
      );
    });

    it('入站渠道不可考时才回退到首个绑定渠道', async () => {
      const adapter = arrangeTeamChannel();
      adapter.finishStream.mockResolvedValue(false);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { messageChannelId: 'mc_a' },
        { messageChannelId: 'mc_b' },
      ]);
      prisma.messageChannel.findUnique.mockImplementation(
        async (query: { where?: { id?: string } }) =>
          query.where?.id === 'mc_b'
            ? { id: 'mc_b', type: 'wecom_aibot' }
            : { id: 'mc_a', type: 'wecom_aibot' },
      );
      // stream 不带 channelId：无从判断用户从哪个机器人发言
      adapter.getStream.mockReturnValue({
        fromUserName: 'Alice',
        chattype: 'group',
      });

      await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(adapter.sendNewMessage).toHaveBeenCalledWith(
        'mc_a',
        expect.any(String),
        undefined,
      );
    });

    it('无 teamId 时从 session.teamId 回填并完成团队投递', async () => {
      arrangeTeamChannel();

      const result = await service.wecomReply(ctx, { text: 'hello' });

      expect(result.wecomSent).toBe(true);
      expect(result.channelId).toBe('c_team_1');
      expect(prisma.session.findFirst).toHaveBeenNthCalledWith(1, {
        where: expect.objectContaining({ workerId }),
        orderBy: { createdAt: 'desc' },
        select: {
          taskId: true,
          teamId: true,
          teamMemberId: true,
          agentId: true,
        },
      });
      expect(prisma.task.findUnique).not.toHaveBeenCalled();
    });

    it('session 只有 taskId 时回退 task.teamId', async () => {
      arrangeTeamChannel(
        {
          id: 's_legacy_1',
          taskId: 't_legacy_1',
          teamId: null,
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
        {
          id: 's_team_1',
          teamId: 'tm_1',
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
      );
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' });

      const result = await service.wecomReply(ctx, { text: 'hello' });

      expect(result.wecomSent).toBe(true);
      expect(prisma.task.findUnique).toHaveBeenCalledWith({
        where: { id: 't_legacy_1' },
        select: { teamId: true },
      });
    });

    it('无团队上下文返回新错误文案，不触达旧 taskId 门', async () => {
      prisma.session.findFirst.mockResolvedValue(null);
      prisma.teamMember.findFirst.mockResolvedValue(null);
      prisma.session.findMany.mockResolvedValue([]);

      const result = await service.wecomReply(ctx, { text: 'hello' });

      expect(result.content[0].text).toBe(
        '发送失败: 无法解析团队上下文（请传 teamId）',
      );
      expect(result.content[0].text).not.toContain('请传 taskId');
      expect(result.content[0].text).not.toContain(
        '团队会话请传 teamId，不要传 taskId',
      );
      expect(prisma.task.findUnique).not.toHaveBeenCalled();
      expect(prisma.teamMessageChannel.findMany).not.toHaveBeenCalled();
    });

    it('最新 external 没有活动 stream 时不调用 finishStream', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.wecomSent).toBe(true);
      expect(adapter.finishStream).not.toHaveBeenCalled();
      expect(adapter.sendNewMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'hello',
        undefined,
      );
    });

    it('活动 stream 超出时间窗时不调用 finishStream', async () => {
      const adapter = arrangeTeamChannel();
      prisma.message.findMany.mockResolvedValue([
        {
          ...externalMessage,
          createdAt: new Date(Date.now() - 11 * 60 * 1000),
        },
      ]);
      adapter.getStream.mockReturnValue({
        fromUserName: 'Alice',
        chattype: 'group',
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.wecomSent).toBe(true);
      expect(adapter.finishStream).not.toHaveBeenCalled();
      expect(adapter.sendNewMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'hello',
        undefined,
      );
    });

    it('他人 processing 占位不被当前回复覆盖', async () => {
      arrangeTeamChannel();
      prisma.message.findFirst.mockImplementation(
        async (query: {
          where?: {
            senderType?: unknown;
            status?: unknown;
            senderInstanceId?: unknown;
          };
        }) => {
          if (query.where?.senderType === SENDER_TYPE.external) {
            return externalMessage;
          }
          if (query.where?.status === MESSAGE_STATUS.processing) {
            return query.where.senderInstanceId === senderInstanceId
              ? null
              : {
                  id: 'm_other_processing',
                  taskId: 't_other',
                  senderInstanceId: 'tmm_other',
                };
          }
          return null;
        },
      );

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.wecomSent).toBe(true);
      expect(prisma.message.update).not.toHaveBeenCalled();
      expect(prisma.message.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ taskId: null }),
        }),
      );
    });

    it('当前成员 processing 占位更新时保留原有 taskId', async () => {
      arrangeTeamChannel();
      prisma.message.findFirst.mockImplementation(
        async (query: {
          where?: {
            senderType?: unknown;
            status?: unknown;
          };
        }) => {
          if (query.where?.senderType === SENDER_TYPE.external) {
            return externalMessage;
          }
          if (query.where?.status === MESSAGE_STATUS.processing) {
            return {
              id: 'm_owned_processing',
              taskId: 't_owned',
              senderInstanceId: senderInstanceId,
            };
          }
          return null;
        },
      );
      prisma.message.update.mockResolvedValue({
        id: 'm_owned_processing',
        taskId: 't_owned',
        content: { text: '@Alice hello' },
        status: MESSAGE_STATUS.sent,
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.messageId).toBe('m_owned_processing');
      expect(prisma.message.update).toHaveBeenCalledWith({
        where: { id: 'm_owned_processing' },
        data: expect.not.objectContaining({ taskId: null }),
      });
    });

    it('显式 legacy taskId 仍优先使用 session.teamId', async () => {
      arrangeTeamChannel(
        {
          id: 's_legacy_priority',
          taskId: 't_legacy_priority',
          teamId: 'tm_session',
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
        {
          id: 's_auth_priority',
          teamId: 'tm_session',
          teamMemberId: senderInstanceId,
          agentId: senderAgentId,
        },
      );
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_task_fallback' });

      const result = await service.wecomReply(ctx, {
        taskId: 't_legacy_priority',
        selfInstanceId: senderInstanceId,
        text: 'hello',
      });

      expect(result.wecomSent).toBe(true);
      expect(prisma.session.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({ workerId }),
        orderBy: { createdAt: 'desc' },
        select: {
          taskId: true,
          teamId: true,
          teamMemberId: true,
          agentId: true,
        },
      });
      expect(prisma.task.findUnique).not.toHaveBeenCalled();
      expect(prisma.teamMessageChannel.findMany).toHaveBeenCalledWith({
        where: { teamId: 'tm_session' },
        select: { messageChannelId: true },
      });
    });

    it('msgtype=file 缺 media/mediaId → 参数校验不进媒体链路', async () => {
      const adapter = arrangeTeamChannel();

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
      });

      expect(result.content[0].text).toContain('file 需要 media');
      expect((adapter as any).sendMediaMessage).toBeUndefined();
      expect(prisma.message.create).not.toHaveBeenCalled();
    });

    it('msgtype=file 带 mediaId → 跳过上传，直接主动推送（不走被动回复）', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest.fn();
      (adapter as any).replyMedia = jest.fn().mockResolvedValue(true);
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_1',
        filename: '测试报告.docx',
        text: '报告已生成',
      });

      expect(result.wecomSent).toBe(true);
      expect((adapter as any).uploadMediaBuffer).not.toHaveBeenCalled();
      // 官方协议：被动回复（aibot_respond_msg）不支持文件消息 → file 跳过 replyMedia
      expect((adapter as any).replyMedia).not.toHaveBeenCalled();
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_1',
        undefined,
      );
      const created = (prisma.message.create as jest.Mock).mock.calls[0][0];
      expect(created.data.content).toMatchObject({
        msgtype: 'file',
        mediaId: 'media_file_1',
        filename: '测试报告.docx',
      });
    });

    it('msgtype=file 带 media → 字节归档到文档站，附件随群聊镜像落库（可跳文档站）', async () => {
      const adapter = arrangeTeamChannel({
        id: 's_task_1',
        teamId: 'tm_1',
        taskId: 't_0000000001',
        teamMemberId: senderInstanceId,
        agentId: senderAgentId,
      });
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_arch');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('docx-bytes'));
      const saveSpy = jest
        .spyOn(FileStorageService, 'saveBufferFile')
        .mockResolvedValue({
          url: '/uploads/archived.docx',
          name: '报告.docx',
          size: 10,
          ext: 'docx',
        });
      artifactsService.archiveFile.mockReset().mockResolvedValue({
        artifactId: 'art_arch_1',
        version: 1,
        status: 'created',
      });
      prisma.artifactVersion.findMany.mockResolvedValue([]); // 归档表未命中 → 走 /uploads 直读

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/report.docx',
          filename: '报告.docx',
          text: '报告见附件',
        });

        expect(result.wecomSent).toBe(true);
        expect(fsReadSpy).toHaveBeenCalled();
        expect(saveSpy).toHaveBeenCalledWith(
          Buffer.from('docx-bytes'),
          '报告.docx',
        );
        // 归档到文档站（产出物表）：taskId 来自会话回填
        expect(artifactsService.archiveFile).toHaveBeenCalledWith(
          't_0000000001',
          expect.objectContaining({
            fileRef: '/uploads/report.docx',
            storedUrl: '/uploads/archived.docx',
            sha256: expect.any(String),
            title: '报告.docx',
          }),
        );
        // 入群聊：镜像消息挂 legacy 三字段 + 新数组（带 artifactId/taskId）
        const created = (prisma.message.create as jest.Mock).mock.calls[0][0];
        expect(created.data).toMatchObject({
          attachmentUrl: '/uploads/archived.docx',
          attachmentName: '报告.docx',
          attachmentType: 'docx',
          attachments: [
            expect.objectContaining({
              url: '/uploads/archived.docx',
              name: '报告.docx',
              ext: 'docx',
              artifactId: 'art_arch_1',
              taskId: 't_0000000001',
            }),
          ],
        });
      } finally {
        fsReadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    });

    it('msgtype=file 无 task 上下文 → 附件仍入群，但不写归档表（降级）', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_notask');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('pdf-bytes'));
      const saveSpy = jest
        .spyOn(FileStorageService, 'saveBufferFile')
        .mockResolvedValue({
          url: '/uploads/fallback.pdf',
          name: 'fallback.pdf',
          size: 9,
          ext: 'pdf',
        });
      artifactsService.archiveFile.mockReset();

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/manual.pdf',
          filename: 'manual.pdf',
        });

        expect(result.wecomSent).toBe(true);
        expect(artifactsService.archiveFile).not.toHaveBeenCalled();
        const created = (prisma.message.create as jest.Mock).mock.calls[0][0];
        expect(created.data.attachments).toEqual([
          expect.objectContaining({ url: '/uploads/fallback.pdf' }),
        ]);
        expect(created.data.attachments[0]).not.toHaveProperty('artifactId');
      } finally {
        fsReadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    });

    it('团队直聊 media=art_xxx → 团队维度直解 artifactId 并发送（fb_0000000004）', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_art_team');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('archived-docx-bytes'));
      const saveSpy = jest
        .spyOn(FileStorageService, 'saveBufferFile')
        .mockResolvedValue({
          url: '/uploads/team-direct.docx',
          name: 'team-direct.docx',
          size: 20,
          ext: 'docx',
        });
      // 团队直聊会话无 taskId → 走团队维度回退：按 artifactId 直查最新版本，
      // 归属校验 artifact.taskId → task.teamId = 当前团队。
      prisma.artifactVersion.findFirst.mockResolvedValue({
        contentRef: '/uploads/stored.docx',
      });
      prisma.artifact.findUnique.mockResolvedValue({ taskId: 't_owner_1' });
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' });

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: 'art_0000002127@3',
          filename: '报告.docx',
          text: '报告见附件',
        });

        expect(result.wecomSent).toBe(true);
        // 直解不带 artifact.taskId 过滤（任务维度查询才带）
        expect(prisma.artifactVersion.findFirst).toHaveBeenCalledWith({
          where: { artifactId: 'art_0000002127' },
          orderBy: { version: 'desc' },
          select: { contentRef: true, artifactId: true },
        });
        expect(fsReadSpy).toHaveBeenCalled();
        expect((adapter as any).uploadMediaBuffer).toHaveBeenCalledWith(
          Buffer.from('archived-docx-bytes'),
          'file',
          '报告.docx',
          'mc_team_1',
        );
      } finally {
        fsReadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    });

    it('团队直聊 media=art_xxx 未传 filename → 还原产出物真实文件名，镜像附件带 artifactId/taskId', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_art_named');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('archived-docx-bytes'));
      prisma.artifactVersion.findFirst.mockResolvedValue({
        contentRef:
          '/uploads/workspaces/ws_default/12345678-1234-1234-1234-123456789abc__KetaOps-rex-测试报告.docx?exp=1&sig=x',
        artifactId: 'art_0000002226',
      });
      prisma.artifact.findUnique.mockResolvedValue({
        taskId: 't_owner_1',
        title: 'KetaOps rex 查询速度随数据量变化测试报告',
      });
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_1' });

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: 'art_0000002226',
          text: '报告见附件',
        });

        expect(result.wecomSent).toBe(true);
        expect((adapter as any).uploadMediaBuffer).toHaveBeenCalledWith(
          Buffer.from('archived-docx-bytes'),
          'file',
          'KetaOps-rex-测试报告.docx',
          'mc_team_1',
        );
        const created = (prisma.message.create as jest.Mock).mock.calls[0][0];
        expect(created.data.content).toMatchObject({
          msgtype: 'file',
          filename: 'KetaOps-rex-测试报告.docx',
        });
        expect(created.data.attachmentName).toBe('KetaOps-rex-测试报告.docx');
        expect(created.data.attachmentType).toBe('docx');
        expect(created.data.attachments).toEqual([
          expect.objectContaining({
            name: 'KetaOps-rex-测试报告.docx',
            ext: 'docx',
            artifactId: 'art_0000002226',
            taskId: 't_owner_1',
          }),
        ]);
        // 直接复用已归档产出物，不再二次落盘/归档
        expect(artifactsService.archiveFile).not.toHaveBeenCalled();
      } finally {
        fsReadSpy.mockRestore();
      }
    });

    it('团队直聊 media=art_xxx 归属他团队 → 拒绝拉取（fail-closed 越权防护）', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest.fn();
      prisma.artifactVersion.findFirst.mockResolvedValue({
        contentRef: '/uploads/other-team.docx',
      });
      prisma.artifact.findUnique.mockResolvedValue({ taskId: 't_owner_other' });
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_other' });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        media: 'art_0000009999',
        filename: 'x.docx',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('不属于当前团队');
      expect((adapter as any).uploadMediaBuffer).not.toHaveBeenCalled();
      expect(workerClient.fetchFile).not.toHaveBeenCalled();
    });

    it('团队直聊 media 非 art_ 非绝对路径 → 指引文案不再要求传 taskId', async () => {
      arrangeTeamChannel();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        media: 'relative/path.docx',
      });

      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('worker 工作区绝对路径');
      expect(text).toContain('属于当前团队的已归档');
      // 旧文案自相矛盾（schema 无 taskId 参数却让用户传），不得再出现
      expect(text).not.toContain('请传 taskId');
    });

    it('media=/uploads/... 控制面不存在（ENOENT）→ 回退 worker 拉取并上传', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_worker_fallback');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockResolvedValue(Buffer.from('worker-bytes'));
      const saveSpy = jest
        .spyOn(FileStorageService, 'saveBufferFile')
        .mockResolvedValue({
          url: '/uploads/worker-fallback.md',
          name: 'missing.md',
          size: 12,
          ext: 'md',
        });
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockRejectedValue(
          Object.assign(
            new Error(
              "ENOENT: no such file or directory, open '/app/uploads/missing.md'",
            ),
            { code: 'ENOENT' },
          ),
        );

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/missing.md',
          filename: 'missing.md',
        });

        expect(result.wecomSent).toBe(true);
        // /uploads 未命中 → 不直接失败，继续按 worker 绝对路径拉取
        expect(workerClient.fetchFile).toHaveBeenCalledWith(
          expect.anything(),
          '/uploads/missing.md',
        );
        expect((adapter as any).uploadMediaBuffer).toHaveBeenCalledWith(
          Buffer.from('worker-bytes'),
          'file',
          'missing.md',
          'mc_team_1',
        );
      } finally {
        fsReadSpy.mockRestore();
        saveSpy.mockRestore();
      }
    });

    it('media=/uploads/... 控制面与 worker 均未命中 → 错误聚合且提示可操作路径', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest.fn();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      prisma.worker.findUnique.mockResolvedValue({ capabilities: {} });
      workerClient.fetchFile.mockRejectedValue(
        new Error('worker 不可用：file fetch HTTP 404'),
      );
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockRejectedValue(
          Object.assign(
            new Error(
              "ENOENT: no such file or directory, open '/app/uploads/missing.md'",
            ),
            { code: 'ENOENT' },
          ),
        );

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/missing.md',
        });

        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain('控制面 /uploads 未命中');
        expect(text).toContain('worker 拉取也失败');
        expect(text).toContain('worker 工作区绝对路径');
        expect((adapter as any).uploadMediaBuffer).not.toHaveBeenCalled();
      } finally {
        fsReadSpy.mockRestore();
      }
    });

    it('media=/uploads/... 非 ENOENT 读取错误 → 不回退 worker，直接失败', async () => {
      arrangeTeamChannel();
      prisma.artifactVersion.findMany.mockResolvedValue([]);
      const fsReadSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValue(
        Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        }),
      );

      try {
        const result = await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/forbidden.md',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('EACCES');
        expect(workerClient.fetchFile).not.toHaveBeenCalled();
      } finally {
        fsReadSpy.mockRestore();
      }
    });

    it('媒体上传必须带目标渠道 channelId（多 bot media_id 隔离，否则 40007）', async () => {
      const adapter = arrangeTeamChannel();
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_x');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      const fsReadSpy = jest
        .spyOn(fs.promises, 'readFile')
        .mockResolvedValue(Buffer.from('docx-bytes'));

      try {
        await service.wecomReply(ctx, {
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          msgtype: 'file',
          media: '/uploads/report.docx',
          filename: 'report.docx',
        });
      } finally {
        fsReadSpy.mockRestore();
      }

      expect((adapter as any).uploadMediaBuffer).toHaveBeenCalledWith(
        expect.anything(),
        'file',
        'report.docx',
        'mc_team_1',
      );
    });

    it('多群共用 bot：入站 stream.chatid 透传给出站发送（否则回退 lastChatid 会发错群）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: 'Alice',
        chattype: 'group',
        chatid: 'wriGjxCgAA_groupA',
      });
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_g');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_g',
      });

      expect(result.wecomSent).toBe(true);
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_g',
        'wriGjxCgAA_groupA',
      );
    });

    it('无活动 stream（stream 无 chatid）→ 出站第 4 参为 undefined（适配器回退 lastChatid）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_h');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);

      await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_h',
      });

      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_h',
        undefined,
      );
    });

    it('内存流失效 → 回退持久化 chatid 锚点（多群共用 bot 不再依赖 lastChatid）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_anchor');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      // 最近外部消息带持久化 chatid（新列）
      prisma.message.findMany.mockResolvedValue([
        { externalChatId: 'wriGjxCgAA_anchor' },
      ]);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_anchor',
      });

      expect(result.wecomSent).toBe(true);
      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            senderType: SENDER_TYPE.external,
            externalChatId: { not: null },
          }),
        }),
      );
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_anchor',
        'wriGjxCgAA_anchor',
      );
    });

    it('锚点也查不到（历史消息未持久化 chatid）→ 仍回退 lastChatid（undefined）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_none');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      prisma.message.findMany.mockResolvedValue([]);

      await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_none',
      });

      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_none',
        undefined,
      );
    });

    it('msgtype=file 无活动 stream → 回退 sendMediaMessage 主动推送 file 类型', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_2');
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_2',
      });

      expect(result.wecomSent).toBe(true);
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_file_2',
        undefined,
      );
    });

    it('回归：file 发送全失败且无 card 时，catch 日志不因 JSON.stringify(undefined).slice 崩溃，返回结构化错误', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest
        .fn()
        .mockResolvedValue('media_file_3');
      (adapter as any).replyMedia = jest.fn().mockResolvedValue(false);
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(false);

      // 修复前：catch 内 `JSON.stringify(resolvedCard ?? args.card)` 在 card 均缺省时
      // 得 undefined → `.slice` 抛 TypeError → 逃逸为 -32603。现应正常返回结构化结果。
      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_file_3',
      });

      expect(result.wecomSent).toBe(false);
      expect(result.content[0].text).toContain('file 发送失败');
    });

    /**
     * 2026-10-16 私聊误投事故：replyToUser 指定 Long，file 却因私聊入站帧无 chatid
     * 而落到渠道级 lastChatid（Yang），工具还因 fromName 捏造回报了成功。
     * 以下 4 条钉死「指定回复对象 → 地址必须可验证，否则中止」。
     */
    it('replyToUser + 私聊 stream 锚点 → file 推送到该用户地址（非渠道 lastChatid）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: '企微用户-Long',
        chattype: 'single',
        chatid: 'u_long',
        channelId: 'mc_team_1',
      });
      (adapter as any).uploadMediaBuffer = jest.fn();
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_long_1',
        replyToUser: '企微用户-Long',
      });

      expect(result.wecomSent).toBe(true);
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_long_1',
        'u_long',
      );
    });

    it('replyToUser + 无活跃流无锚点 + file → isError 且零发送（不误投 lastChatid）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest.fn();
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      prisma.message.findMany.mockResolvedValue([]);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_long_2',
        replyToUser: '企微用户-Long',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('企微用户-Long');
      expect(result.content[0].text).toContain('未能定位其企微会话');
      expect((adapter as any).sendMediaMessage).not.toHaveBeenCalled();
      expect((adapter as any).replyMedia).not.toHaveBeenCalled();
      expect((adapter as any).uploadMediaBuffer).not.toHaveBeenCalled();
      // 群聊镜像同样不写：收件人未经验证时不该留下「已回复」痕迹
      expect(prisma.message.create).not.toHaveBeenCalled();
      expect(prisma.message.update).not.toHaveBeenCalled();
    });

    it('未指定 replyToUser + 无锚点 → 仍回退 lastChatid（undefined），旧行为不变', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue(undefined);
      (adapter as any).uploadMediaBuffer = jest.fn();
      (adapter as any).replyMedia = jest.fn();
      (adapter as any).sendMediaMessage = jest.fn().mockResolvedValue(true);
      prisma.message.findMany.mockResolvedValue([]);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'file',
        mediaId: 'media_none_1',
      });

      expect(result.isError).toBeFalsy();
      expect(result.wecomSent).toBe(true);
      expect((adapter as any).sendMediaMessage).toHaveBeenCalledWith(
        'mc_team_1',
        'file',
        'media_none_1',
        undefined,
      );
    });

    it('template_card 被动失败后主动推送，第 3 参带被指定用户的会话地址', async () => {
      const adapter = arrangeTeamChannel();
      adapter.getStream.mockReturnValue({
        fromUserName: '企微用户-Long',
        chattype: 'single',
        chatid: 'u_long',
        channelId: 'mc_team_1',
      });
      (adapter as any).replyTemplateCard = jest.fn().mockResolvedValue(false);
      (adapter as any).sendTemplateCard = jest.fn().mockResolvedValue(true);

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        msgtype: 'template_card',
        replyToUser: '企微用户-Long',
        card: {
          card_type: 'text_notice',
          main_title: { title: '季度报告', desc: '已生成' },
          sub_title_text: '详情请查看',
        },
      });

      expect(result.wecomSent).toBe(true);
      expect((adapter as any).replyTemplateCard).toHaveBeenCalled();
      expect((adapter as any).sendTemplateCard).toHaveBeenCalledWith(
        'mc_team_1',
        expect.any(Object),
        'u_long',
      );
    });

    it('指定 replyToUser 时 sendFallbackMessage 同样带目标地址（不落到 lastChatid）', async () => {
      const adapter = arrangeTeamChannel();
      adapter.finishStream.mockResolvedValue(false);
      adapter.sendNewMessage.mockResolvedValue(false);
      adapter.getStream.mockReturnValue({
        fromUserName: '企微用户-Long',
        chattype: 'single',
        chatid: 'u_long',
        channelId: 'mc_team_1',
      });

      const result = await service.wecomReply(ctx, {
        teamId: 'tm_1',
        selfInstanceId: senderInstanceId,
        text: '收到',
        replyToUser: '企微用户-Long',
      });

      expect(result.wecomSent).toBe(true);
      expect(adapter.sendNewMessage).toHaveBeenCalledWith(
        'mc_team_1',
        expect.any(String),
        'u_long',
      );
      expect(adapter.sendFallbackMessage).toHaveBeenCalledWith(
        'mc_team_1',
        expect.any(String),
        'u_long',
      );
    });
  });

  describe('回填溯源与自有会话优先（2026-10-13 值班群事故修复）', () => {
    it('团队上下文为回填推断且该团队未绑定企微 → 报「回填推断 + 请显式传参」并 isError:true（不再误导为「当前团队未绑定」）', async () => {
      prisma.session.findFirst.mockReset();
      prisma.session.findFirst.mockResolvedValue({
        taskId: null,
        teamId: 'tm_x',
        teamMemberId: senderInstanceId,
        agentId: senderAgentId,
      });
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);

      const result = await service.wecomReply(
        {
          workerId,
          resolvedContext: { teamId: 'tm_x', fromFallback: true },
        } as never,
        { text: 'hi' },
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('回填推断');
      expect(result.content[0].text).toContain(
        '请显式传 teamId 与 selfInstanceId',
      );
      expect(result.content[0].text).not.toBe(
        '发送失败: 当前团队与成员均未绑定企业微信渠道（可在「集成」或成员编辑里绑定）',
      );
    });

    it('显式传 teamId 时即使未绑定也保持原文案（不误标为回填）', async () => {
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);
      prisma.session.findFirst.mockResolvedValue({
        id: 's_x',
        taskId: null,
        teamId: 'tm_explicit',
        teamMemberId: senderInstanceId,
        agentId: senderAgentId,
      });

      const result = await service.wecomReply(
        { workerId, resolvedContext: { fromFallback: false } } as never,
        { teamId: 'tm_explicit', selfInstanceId: senderInstanceId, text: 'hi' },
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        '发送失败: 当前团队与成员均未绑定企业微信渠道（可在「集成」或成员编辑里绑定）',
      );
    });

    it('双空上下文回退：有 selfInstanceId 时按该成员**自己的**会话解析团队，不取 worker 最近会话', async () => {
      prisma.session.findFirst.mockReset();
      prisma.session.findFirst.mockImplementation(
        async (q: { where?: Record<string, unknown> }) => {
          const w = q.where ?? {};
          // 自有会话解析：{teamMemberId, workerId}（无 teamId）→ 命中正确团队
          if (w.teamMemberId === senderInstanceId && w.teamId === undefined) {
            return {
              taskId: null,
              teamId: 'tm_own',
              teamMemberId: senderInstanceId,
              agentId: senderAgentId,
            };
          }
          // assertWorkerTeam：{teamId, workerId[, teamMemberId]}
          if (w.teamId === 'tm_own') {
            return { id: 's_own', teamMemberId: senderInstanceId };
          }
          return null;
        },
      );

      const resolved = await service.resolveToolCallerWithContext(
        { workerId },
        { selfInstanceId: senderInstanceId },
      );

      expect(resolved.callerId).toBe(senderInstanceId);
      expect(resolved.teamId).toBe('tm_own');
    });

    it('双空且未传 selfInstanceId → 403 fail-closed（M0：不再按 worker 最近会话回填）', async () => {
      await expect(
        service.resolveToolCallerWithContext({ workerId }, {}),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'PLATFORM_MCP_TOOL_NOT_PERMITTED',
        }),
      });
      // 无身份线索时不再查询任何会话行（避免猜测归属）
      expect(prisma.session.findFirst).not.toHaveBeenCalled();
    });

    it('双空 + selfInstanceId 但解析不到自己的唯一会话 → 403 fail-closed（不采纳他人会话）', async () => {
      prisma.session.findFirst.mockReset();
      prisma.session.findFirst.mockResolvedValue(null);
      prisma.session.findMany.mockResolvedValue([]);

      await expect(
        service.resolveToolCallerWithContext(
          { workerId },
          { selfInstanceId: senderInstanceId },
        ),
      ).rejects.toThrow(/无法从显式 selfInstanceId/);
      // 不再回退「worker 最近会话」：findFirst 只用于 selfInstanceId 精确解析
      const calls = prisma.session.findFirst.mock.calls.map(
        (c) => c[0] as { where: Record<string, unknown> },
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].where.teamMemberId).toBe(senderInstanceId);
    });
  });

  describe('secret_command（阻塞式敏感命令）', () => {
    const SENTINEL = 's3cr3t-A9f';
    const secretArgs = (overrides: Record<string, unknown> = {}) => ({
      taskId,
      selfInstanceId: senderInstanceId,
      command:
        'curl -s -H "Authorization: Bearer {{TOKEN}}" https://example.internal/deploy',
      variables: [
        { name: 'TOKEN', label: '部署 Token', secret: true, required: true },
      ],
      ...overrides,
    });

    const workerResult = (overrides: Record<string, unknown> = {}) => ({
      requestId: 'secmd_1',
      status: 'succeeded',
      exitCode: 0,
      durationMs: 42,
      stdout: 'deployed\n',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      ...overrides,
    });

    /** 归属 + worker 行 + 默认成功回包。 */
    const setupSecret = () => {
      allowWorker();
      prisma.session.findFirst.mockResolvedValue({
        id: 's_1',
        agentId: senderAgentId,
        teamMemberId: senderInstanceId,
        instanceRef: 'ses_0001',
      });
      prisma.worker.findUnique.mockResolvedValue({
        id: workerId,
        capabilities: { execBaseUrl: 'http://w1:4198' },
      } as any);
      workerClient.runSecretCommand.mockResolvedValue(workerResult());
    };

    type SecretHookOptions = { onSecretResolved: (a: unknown) => void };

    /**
     * 同步钩子注入：createSecretForPlatform **返回前**即触发终态钩子（早于处理器
     * 进入 await），钉住「deferred 必须先于创建」这一顺序约束。
     */
    const injectSyncHook = (
      outcome: 'provided' | 'cancelled',
      secrets: Record<string, string> | null,
    ) => {
      questionsService.createSecretForPlatform.mockImplementation(
        (_taskId: string, _input: unknown, options: SecretHookOptions) => {
          options.onSecretResolved({
            outcome,
            secrets,
            actor: { type: 'user', id: 'u_1' },
          });
          return { id: 'aq_1', requestId: 'que_platform_1' };
        },
      );
    };

    /** 延迟钩子：测试侧自行决定何时触发终态（并发/超时/断开用例）。 */
    const captureHook = () => {
      let hook:
        | ((a: {
            outcome: 'provided' | 'cancelled';
            secrets: Record<string, string> | null;
            actor: { type: string; id: string };
          }) => Promise<void> | void)
        | undefined;
      questionsService.createSecretForPlatform.mockImplementation(
        (_taskId: string, _input: unknown, options: SecretHookOptions) => {
          hook = options.onSecretResolved as typeof hook;
          return { id: 'aq_1', requestId: 'que_platform_1' };
        },
      );
      return {
        fire: (
          outcome: 'provided' | 'cancelled',
          secrets: Record<string, string> | null,
        ) =>
          (hook as (a: unknown) => Promise<void> | void)?.({
            outcome,
            secrets,
            actor: { type: 'user', id: 'u_1' },
          }),
      };
    };

    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const sentinelHits = (value: unknown) =>
      JSON.stringify(value).split(SENTINEL).length - 1;

    it('模板/变量/cwd/timeout 非法 → 400 SECRET_COMMAND_INVALID（不创建 question 不调 worker）', async () => {
      setupSecret();
      const invalid = [
        { command: 'echo {{A}} {{B}}', variables: [{ name: 'A' }] },
        {
          command: 'echo {{A}}',
          variables: [{ name: 'A' }, { name: 'A' }],
        },
        {
          command: 'echo {{A}}',
          variables: [{ name: 'A' }, { name: 'B' }],
        },
        { cwd: '/etc' },
        { cwd: 'a/../../etc' },
        { timeoutSec: 301 },
        { timeoutSec: 0 },
        { command: '' },
      ];
      for (const overrides of invalid) {
        await expectCode(
          service.secretCommand(ctx, secretArgs(overrides)),
          BadRequestException,
          PLATFORM_MCP_ERRORS.SECRET_COMMAND_INVALID,
        );
      }
      expect(questionsService.createSecretForPlatform).not.toHaveBeenCalled();
      expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
    });

    it('归属校验缺失 → 403 PLATFORM_MCP_FORBIDDEN（与其余工具同门）', async () => {
      denyWorker();
      await expectCode(
        service.secretCommand(ctx, secretArgs()),
        ForbiddenException,
        PLATFORM_MCP_ERRORS.FORBIDDEN,
      );
      expect(questionsService.createSecretForPlatform).not.toHaveBeenCalled();
    });

    it('happy：同步钩子给 secret → 调 worker（timeoutMs=60s+5s）→ succeeded，envelope 无明文无渲染命令', async () => {
      setupSecret();
      injectSyncHook('provided', { TOKEN: SENTINEL });

      const env = await service.secretCommand(
        ctx,
        secretArgs({ cwd: 'deploy' }),
      );

      expect(env.status).toBe('succeeded');
      expect(env).toMatchObject({
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 42,
        stdout: 'deployed\n',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      expect(env.variables).toEqual([
        {
          name: 'TOKEN',
          label: '部署 Token',
          secret: true,
          required: true,
          provided: true,
        },
      ]);
      expect(env.command).toContain('{{TOKEN}}');

      const [workerRef, opts] = workerClient.runSecretCommand.mock.calls[0];
      expect(workerRef).toMatchObject({ id: workerId });
      expect(opts).toMatchObject({
        commandTemplate: expect.stringContaining('{{TOKEN}}'),
        secrets: { TOKEN: SENTINEL },
        timeoutMs: 65_000,
        cwd: 'deploy',
        taskId,
        sessionId: 'ses_0001',
      });
      expect(String(opts.requestId)).toMatch(/^secmd_/);

      const json = JSON.stringify(env);
      expect(sentinelHits(env)).toBe(0);
      expect(env.command).toBe(secretArgs().command);
      expect(json).not.toContain('"cwd"');
      expect(json).not.toContain('"secrets"');
      expect(workerDispatcher.keepAliveSession).not.toHaveBeenCalled();
    });

    it('worker 非零退出 → failed；超时 → timeout+timedOut', async () => {
      setupSecret();
      injectSyncHook('provided', { TOKEN: SENTINEL });
      workerClient.runSecretCommand.mockResolvedValue(
        workerResult({ status: 'failed', exitCode: 2, stderr: 'boom\n' }),
      );
      const failed = await service.secretCommand(ctx, secretArgs());
      expect(failed.status).toBe('failed');
      expect(failed.exitCode).toBe(2);
      expect(failed.timedOut).toBe(false);

      workerClient.runSecretCommand.mockResolvedValue(
        workerResult({ status: 'timeout', exitCode: null, stdout: '' }),
      );
      const timedOut = await service.secretCommand(ctx, secretArgs());
      expect(timedOut).toMatchObject({
        status: 'timeout',
        timedOut: true,
        exitCode: null,
      });
    });

    it('worker 回包含明文 secret（未脱敏兜底）→ envelope 二次精确脱敏，序列化 0 命中', async () => {
      setupSecret();
      workerClient.runSecretCommand.mockResolvedValue(
        workerResult({
          status: 'failed',
          exitCode: 1,
          stdout: `echoed ${SENTINEL}`,
          stderr: `auth rejected: ${SENTINEL}`,
        }),
      );
      injectSyncHook('provided', { TOKEN: SENTINEL });

      const env = await service.secretCommand(ctx, secretArgs());

      expect(sentinelHits(env)).toBe(0);
      expect(env.stdout).toBe('echoed ***');
      expect(env.stderr).toBe('auth rejected: ***');
      expect(env.stdoutTruncated).toBe(false);
    });

    it('hook 返回 secrets:null → cancelled，且绝不调 worker', async () => {
      setupSecret();
      injectSyncHook('cancelled', null);

      const env = await service.secretCommand(ctx, secretArgs());

      expect(env.status).toBe('cancelled');
      expect(env.variables[0].provided).toBe(false);
      expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      expect(sentinelHits(env)).toBe(0);
    });

    it('同会话并发第二次调用 → 409 SECRET_COMMAND_CONFLICT（handler 自持单 in-flight 门）', async () => {
      setupSecret();
      const hook = captureHook();

      const first = service.secretCommand(ctx, secretArgs());
      await tick();
      expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(1);

      await expectCode(
        service.secretCommand(ctx, secretArgs()),
        ConflictException,
        PLATFORM_MCP_ERRORS.SECRET_COMMAND_CONFLICT,
      );
      expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(1);

      await hook.fire('cancelled', null);
      expect((await first).status).toBe('cancelled');

      const again = service.secretCommand(ctx, secretArgs());
      await tick();
      await hook.fire('cancelled', null);
      expect((await again).status).toBe('cancelled');
      expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(2);
      expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
    });

    it('MCP 客户端断开（ctx.signal abort）→ 取消 pending question，不执行命令；迟到提交亦不执行', async () => {
      setupSecret();
      const hook = captureHook();
      const controller = new AbortController();

      const pending = service.secretCommand(
        ctx,
        secretArgs(),
        controller.signal,
      );
      await tick();
      expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(1);

      controller.abort();
      const env = await pending;
      expect(env.status).toBe('cancelled');
      expect(questionsService.reply).toHaveBeenCalledWith('aq_1', {
        secrets: null,
      });
      expect(workerClient.runSecretCommand).not.toHaveBeenCalled();

      await hook.fire('provided', { TOKEN: SENTINEL });
      expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      expect(sentinelHits(env)).toBe(0);
    });

    it('输入超预算 540s → input_timeout + 取消 pending question；keepalive 每 60s 至少一次，settle 后停止', async () => {
      jest.useFakeTimers();
      try {
        setupSecret();
        captureHook();

        const pending = service.secretCommand(ctx, secretArgs());
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(SECRET_INPUT_BUDGET_MS - 1);
        expect(workerDispatcher.keepAliveSession).toHaveBeenCalledTimes(8);

        await jest.advanceTimersByTimeAsync(2);
        const env = await pending;
        expect(env.status).toBe('input_timeout');
        expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
        expect(questionsService.reply).toHaveBeenCalledWith('aq_1', {
          secrets: null,
        });

        const afterSettle = workerDispatcher.keepAliveSession.mock.calls.length;
        expect(afterSettle).toBeGreaterThanOrEqual(8);
        await jest.advanceTimersByTimeAsync(60_000 * 5);
        expect(workerDispatcher.keepAliveSession).toHaveBeenCalledTimes(
          afterSettle,
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('等待与执行期间 keepalive 至少每 60s 一次（长执行）并在 settle 后 clearInterval', async () => {
      jest.useFakeTimers();
      try {
        setupSecret();
        const hook = captureHook();
        let releaseWorker: (() => void) | undefined;
        workerClient.runSecretCommand.mockImplementation(
          () =>
            new Promise((resolve) => {
              releaseWorker = () => resolve(workerResult());
            }),
        );

        const pending = service.secretCommand(ctx, secretArgs());
        await jest.advanceTimersByTimeAsync(0);
        await hook.fire('provided', { TOKEN: SENTINEL });
        await jest.advanceTimersByTimeAsync(0);
        expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);

        // 执行期间 3 个 60s 心跳
        await jest.advanceTimersByTimeAsync(60_000 * 3);
        expect(workerDispatcher.keepAliveSession).toHaveBeenCalledTimes(3);

        releaseWorker?.();
        const env = await pending;
        expect(env.status).toBe('succeeded');

        const afterSettle = workerDispatcher.keepAliveSession.mock.calls.length;
        expect(afterSettle).toBe(3);
        await jest.advanceTimersByTimeAsync(60_000 * 2);
        expect(workerDispatcher.keepAliveSession).toHaveBeenCalledTimes(
          afterSettle,
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('worker 400/409/5xx 只经 httpStatus 区分，异常 message 一律无 secret', async () => {
      const failing = (detail: string, status: number) => {
        workerClient.runSecretCommand.mockRejectedValue(
          new WorkerUnavailableException(workerId, detail, status),
        );
      };
      const messageOf = async (promise: Promise<unknown>) => {
        const err = await promise.then(
          () => undefined,
          (e: unknown) => e as { message?: string },
        );
        return err?.message ?? '';
      };

      setupSecret();
      injectSyncHook('provided', { TOKEN: SENTINEL });

      failing(`secret-command HTTP 400 ${SENTINEL}`, 400);
      await expectCode(
        service.secretCommand(ctx, secretArgs()),
        BadRequestException,
        PLATFORM_MCP_ERRORS.SECRET_COMMAND_INVALID,
      );
      const message400 = await messageOf(
        service.secretCommand(ctx, secretArgs()),
      );
      expect(message400).not.toContain(SENTINEL);

      failing(`secret-command HTTP 409 ${SENTINEL}`, 409);
      await expectCode(
        service.secretCommand(ctx, secretArgs()),
        ConflictException,
        PLATFORM_MCP_ERRORS.SECRET_COMMAND_CONFLICT,
      );

      failing('secret-command HTTP 500', 500);
      await expectCode(
        service.secretCommand(ctx, secretArgs()),
        ServiceUnavailableException,
        PLATFORM_MCP_ERRORS.SECRET_COMMAND_UNAVAILABLE,
      );
      expect(sentinelHits(message400)).toBe(0);
    });

    // ------------------------------------------------------------------
    // sensitive-command-tool todo 9：跨包不回显 sink + 看门狗保活集成（正证/反证）
    // ------------------------------------------------------------------

    /** 测试态静默窗口（生产 600s 不变，由 worker-dispatcher 默认值测试锁定）。 */
    const WATCHDOG_WAKE_MS = 10_000;

    const SINK_DIR = process.env.VTEAM_TASK9_SINK_DIR;
    const dumpSink = (file: string, text: string): void => {
      if (!SINK_DIR) return;
      fs.mkdirSync(SINK_DIR, { recursive: true });
      fs.appendFileSync(path.join(SINK_DIR, file), `${text}\n`);
    };

    const setKeepaliveCadence = (ms: number): void => {
      (
        platformConstants as unknown as Record<string, number>
      ).SECRET_COMMAND_KEEPALIVE_MS = ms;
    };

    /**
     * 真实 WorkerDispatcher（静默窗口 = wakeMs）：platform-mcp 只拿到 mock，这里补一台
     * 生产实例，让 keepAliveSession → 静默 watchdog → 唤醒/判败走真实代码。
     * 只 mock 构造与 watchdog 需要的 DB/入口；dispatchAgentMention 被 spy 以观察唤醒文本。
     */
    const buildWatchdogDispatcher = (wakeMs: number): WorkerDispatcher => {
      const watchdogPrisma = {
        session: {
          update: jest.fn().mockResolvedValue({ id: 's_1' }),
          findUnique: jest.fn().mockResolvedValue({
            id: 's_1',
            taskId: null,
            teamId: 'tm_1',
            teamMemberId: senderInstanceId,
          }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        worker: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: workerId, status: 'online' }),
        },
        agent: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: senderAgentId, defaultModelId: null }),
        },
        artifact: { findMany: jest.fn().mockResolvedValue([]) },
        chatChannel: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'ch_1', type: CHANNEL_TYPE.team_group }),
        },
      };
      const watchdogConfig = {
        get: jest.fn((key: string) =>
          key === 'SILENT_SESSION_WAKE_MS'
            ? String(wakeMs)
            : key === 'WATCHDOG_AUDIT_ONLY'
              ? 'false'
              : undefined,
        ),
      };
      const watchdogIngress = {
        onTaskCompleted: jest.fn().mockReturnThis(),
        onAgentStatus: jest.fn().mockReturnThis(),
        onSessionActivity: jest.fn().mockReturnThis(),
      };
      return new WorkerDispatcher(
        watchdogPrisma as unknown as never,
        idGen as unknown as never,
        realtime as unknown as never,
        undefined as unknown as never,
        undefined as unknown as never,
        undefined as unknown as never,
        undefined as unknown as never,
        watchdogConfig as unknown as never,
        watchdogIngress as unknown as never,
        undefined,
        undefined,
        executionPolicyService as unknown as never,
      );
    };

    /** 完整「等待输入 + 执行」周期：keepalive=true 走生产处理器间隔，false = 临时禁用保活。 */
    const runWatchdogCycle = async (keepalive: boolean) => {
      const dispatcher = buildWatchdogDispatcher(WATCHDOG_WAKE_MS);
      const wakeErrors: Array<{ error?: string }> = [];
      dispatcher.onError((e: { error?: string }) => wakeErrors.push(e));
      const wakeDispatch = jest
        .spyOn(dispatcher, 'dispatchAgentMention')
        .mockResolvedValue(undefined as never);
      const keepAliveCalls: string[] = [];
      setupSecret();
      const hook = captureHook();
      if (keepalive) {
        workerDispatcher.keepAliveSession.mockImplementation((id: string) => {
          keepAliveCalls.push(id);
          return dispatcher.keepAliveSession(id);
        });
      }
      let releaseWorker: (() => void) | undefined;
      workerClient.runSecretCommand.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseWorker = () => resolve(workerResult());
          }),
      );
      const watchdogHost = dispatcher as unknown as {
        startPendingWatchdog: (...args: unknown[]) => void;
      };
      watchdogHost.startPendingWatchdog(
        'team:tm_1',
        senderAgentId,
        's_1',
        workerId,
        senderInstanceId,
      );
      try {
        const pending = service.secretCommand(ctx, secretArgs());
        await jest.advanceTimersByTimeAsync(0);

        // 等待输入段：跨 3 个静默窗口（每窗口 wake/10 就有一次保活）
        await jest.advanceTimersByTimeAsync(WATCHDOG_WAKE_MS - 1);
        const keepAliveBeforeExpiry = keepAliveCalls.length;
        await jest.advanceTimersByTimeAsync(WATCHDOG_WAKE_MS * 2);

        await hook.fire('provided', { TOKEN: SENTINEL });
        await jest.advanceTimersByTimeAsync(0);
        expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);

        // 执行段：再跨 2 个静默窗口
        await jest.advanceTimersByTimeAsync(WATCHDOG_WAKE_MS * 2);
        releaseWorker?.();
        const envelope = await pending;

        const agentErrors = realtime.broadcast.mock.calls.filter(
          (c) => c[0] === EVENT_TYPES.AGENT_ERROR,
        );
        const settledCalls =
          workerDispatcher.keepAliveSession.mock.calls.length;
        return {
          keepAliveBeforeExpiry,
          keepAliveAfterSettle: settledCalls,
          wakeDispatch,
          wakeErrors,
          agentErrors,
          envelope,
          broadcasts: JSON.stringify(realtime.broadcast.mock.calls),
        };
      } finally {
        dispatcher.onModuleDestroy();
      }
    };

    it('看门狗正证：SILENT_SESSION_WAKE_MS 调低 + 生产 keepalive 缩放 wake/10 → 等待+执行全周期过期前 ≥1 次保活、0 次唤醒、0 次 silent_session_timeout', async () => {
      jest.useFakeTimers();
      const productionCadence = platformConstants.SECRET_COMMAND_KEEPALIVE_MS;
      try {
        expect(productionCadence).toBe(60_000);
        setKeepaliveCadence(WATCHDOG_WAKE_MS / 10);
        expect(platformConstants.SECRET_COMMAND_KEEPALIVE_MS).toBe(
          WATCHDOG_WAKE_MS / 10,
        );

        const r = await runWatchdogCycle(true);

        expect(r.keepAliveBeforeExpiry).toBeGreaterThanOrEqual(1);
        expect(r.keepAliveAfterSettle).toBeGreaterThanOrEqual(40);
        expect(r.wakeDispatch).not.toHaveBeenCalled();
        expect(r.wakeErrors).toHaveLength(0);
        expect(r.agentErrors).toHaveLength(0);
        expect(r.broadcasts).not.toContain('【自动恢复】');
        expect(r.broadcasts).not.toContain('silent_session_timeout');
        expect(r.envelope.status).toBe('succeeded');
        expect(sentinelHits(r.envelope)).toBe(0);
        expect(sentinelHits(r.broadcasts)).toBe(0);
      } finally {
        setKeepaliveCadence(productionCadence);
        jest.useRealTimers();
      }
      expect(platformConstants.SECRET_COMMAND_KEEPALIVE_MS).toBe(60_000);
    });

    it('看门狗反证：同一周期临时禁用 keepalive → 必然 3 次【自动恢复】唤醒 + silent_session_timeout（正证三条断言全红）', async () => {
      jest.useFakeTimers();
      const productionCadence = platformConstants.SECRET_COMMAND_KEEPALIVE_MS;
      try {
        setKeepaliveCadence(WATCHDOG_WAKE_MS / 10);
        const r = await runWatchdogCycle(false);

        expect(r.keepAliveBeforeExpiry).toBe(0);
        expect(r.wakeDispatch).toHaveBeenCalledTimes(MAX_SILENT_WAKE_ATTEMPTS);
        expect(r.wakeDispatch.mock.calls[0][0]).toMatchObject({
          kind: 'wake',
          text: expect.stringContaining('【自动恢复】'),
        });
        expect(r.wakeErrors).toHaveLength(1);
        expect(r.wakeErrors[0].error).toMatch(/无事件回流/);
        expect(r.agentErrors).toHaveLength(1);
        expect(r.agentErrors[0][1]).toMatchObject({
          errorType: 'silent_session_timeout',
        });
        expect(r.broadcasts).toContain('silent_session_timeout');
      } finally {
        setKeepaliveCadence(productionCadence);
        jest.useRealTimers();
      }
      expect(platformConstants.SECRET_COMMAND_KEEPALIVE_MS).toBe(60_000);
    });

    it('执行期间客户端断开 → 不取消已下发的命令（只调一次 worker，envelope 照常返回）', async () => {
      setupSecret();
      const hook = captureHook();
      const controller = new AbortController();
      let releaseWorker: (() => void) | undefined;
      workerClient.runSecretCommand.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseWorker = () => resolve(workerResult());
          }),
      );

      const pending = service.secretCommand(
        ctx,
        secretArgs(),
        controller.signal,
      );
      await tick();
      await hook.fire('provided', { TOKEN: SENTINEL });
      await tick();
      expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);

      controller.abort();
      await tick();
      expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);

      releaseWorker?.();
      const envelope = await pending;
      expect(envelope.status).toBe('succeeded');
      expect(sentinelHits(envelope)).toBe(0);
    });

    it('todo 9 sink：全链路 server 日志 / SSE 帧 / tool result 落盘（VTEAM_TASK9_SINK_DIR）且 0 命中', async () => {
      const logLines: string[] = [];
      const logger = (
        service as unknown as { logger: { log: (...args: unknown[]) => void } }
      ).logger;
      const logSpy = jest
        .spyOn(logger, 'log')
        .mockImplementation((...args: unknown[]) => {
          logLines.push(args.map(String).join(' '));
        });
      try {
        setupSecret();
        injectSyncHook('provided', { TOKEN: SENTINEL });

        const envelope = await service.secretCommand(ctx, secretArgs());

        expect(sentinelHits(envelope)).toBe(0);
        expect(sentinelHits(logLines.join('\n'))).toBe(0);
        expect(
          sentinelHits(JSON.stringify(realtime.broadcast.mock.calls)),
        ).toBe(0);
        expect(logLines.length).toBeGreaterThan(0);

        dumpSink('server-secret-command.log', logLines.join('\n'));
        dumpSink('server-tool-result.json', JSON.stringify(envelope, null, 2));
      } finally {
        logSpy.mockRestore();
      }
    });

    // ==================================================================
    // is_0000000001 回归：secret_command 四个平台缺陷
    // ==================================================================

    describe('is_0000000001 问题 1：归属维度改为团队（taskId 降级为可选标注）', () => {
      /** 团队直聊：只传 teamId，任务表完全不参与（不建任务也能配凭据）。 */
      const teamOnlyArgs = (overrides: Record<string, unknown> = {}) => {
        const { taskId: _dropped, ...rest } = secretArgs();
        return { ...rest, teamId: 'tm_1', ...overrides };
      };

      it('只传 teamId → 走团队维度成功下发 worker（不查任务表，createSecret 用 taskId="" + teamId）', async () => {
        setupSecret();
        injectSyncHook('provided', { TOKEN: SENTINEL });
        prisma.task.findUnique.mockReset();

        const env = await service.secretCommand(ctx, teamOnlyArgs());

        expect(env.status).toBe('succeeded');
        // 团队维度不应触碰 task 表（原 bug：团队直聊被迫先建任务）。
        expect(prisma.task.findUnique).not.toHaveBeenCalled();
        expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);
        // worker 侧归属标注：团队维度不带 taskId，带 sessionId。
        const workerArgs = workerClient.runSecretCommand.mock.calls[0][1];
        expect(workerArgs).not.toHaveProperty('taskId');
        expect(workerArgs.sessionId).toBe('ses_0001');
        // secret_input 走团队 scope：taskId 空串 + teamId 显式传入。
        expect(questionsService.createSecretForPlatform).toHaveBeenCalledWith(
          '',
          expect.anything(),
          expect.objectContaining({ teamId: 'tm_1' }),
        );
      });

      it('把团队 id 误传进 taskId 字段（tm_ 前缀）→ 400（明确指引改传 teamId）', async () => {
        setupSecret();
        const err = await service
          .secretCommand(ctx, secretArgs({ teamId: undefined, taskId: 'tm_1' }))
          .then(
            () => undefined,
            (e: unknown) => e as { message?: string },
          );
        // resolveExecContext 抛的是无 code 的裸 BadRequestException（与既有两维度一致）。
        expect(err?.message).toContain('请传 teamId');
        expect(questionsService.createSecretForPlatform).not.toHaveBeenCalled();
        expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      });

      it('teamId 与 taskId 双空 → 400 SECRET_COMMAND_INVALID（不创建 question 不调 worker）', async () => {
        setupSecret();
        await expectCode(
          service.secretCommand(ctx, secretArgs({ taskId: undefined })),
          BadRequestException,
          PLATFORM_MCP_ERRORS.SECRET_COMMAND_INVALID,
        );
        expect(questionsService.createSecretForPlatform).not.toHaveBeenCalled();
        expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      });

      it('T6：teamId 误传任务 id（t_ 前缀）→ 400 对称校验；归属错仍是 403（分层不回退）', async () => {
        setupSecret();
        // 对称：teamId 填 t_ 前缀 → 400（与 taskId 填 tm_ 前缀同层）
        const err400 = await service
          .secretCommand(ctx, teamOnlyArgs({ teamId: 't_0000000001' }))
          .then(
            () => undefined,
            (e: unknown) => e as { message?: string },
          );
        expect(err400?.message).toContain('请传 taskId');
        expect(err400?.message).toContain('tm_ 前缀');
        // 分层：teamId 前缀合法但与该 worker 会话所属团队不匹配 → 403，不是 400。
        // setupSecret 的 session mock 是无差别命中（不看 where 的 teamId），故这里
        // 换成按 teamId 判定的实现，否则 assertWorkerTeam 会假通过、测不到分层。
        prisma.session.findFirst.mockImplementation(
          async (args: { where?: { teamId?: string } }) =>
            args.where?.teamId === 'tm_other'
              ? null
              : {
                  id: 's_1',
                  agentId: senderAgentId,
                  teamMemberId: senderInstanceId,
                  instanceRef: 'ses_0001',
                },
        );
        const err403 = await service
          .secretCommand(ctx, teamOnlyArgs({ teamId: 'tm_other' }))
          .then(
            () => undefined,
            (e: unknown) =>
              e as {
                getResponse(): { code?: string; message?: string };
              },
          );
        expect(err403?.getResponse().code).toBe(PLATFORM_MCP_ERRORS.FORBIDDEN);
        // 前缀误传不得创建 question / 调 worker（任一分支都不得有副作用）
        expect(questionsService.createSecretForPlatform).not.toHaveBeenCalled();
        expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      });

      it('工具 schema：teamId/taskId 皆可选，但双空被 refine 拒绝（团队直聊只传 teamId 可过）', () => {
        const teamOnly = SECRET_COMMAND_SCHEMA.safeParse({
          teamId: 'tm_1',
          selfInstanceId: senderInstanceId,
          command: 'echo {{TOKEN}}',
          variables: [{ name: 'TOKEN' }],
        });
        expect(teamOnly.success).toBe(true);

        const taskOnly = SECRET_COMMAND_SCHEMA.safeParse({
          taskId,
          selfInstanceId: senderInstanceId,
          command: 'echo {{TOKEN}}',
          variables: [{ name: 'TOKEN' }],
        });
        expect(taskOnly.success).toBe(true);

        const neither = SECRET_COMMAND_SCHEMA.safeParse({
          selfInstanceId: senderInstanceId,
          command: 'echo {{TOKEN}}',
          variables: [{ name: 'TOKEN' }],
        });
        expect(neither.success).toBe(false);
      });
    });

    describe('is_0000000001 问题 2：托管模式不拦主 Agent（密钥值仍向用户索取）', () => {
      it('发起人 = 团队主 Agent + managedMode=on → 放行，仍走用户弹窗拿值', async () => {
        setupSecret();
        prisma.team.findUnique.mockResolvedValue({
          managedMode: true,
          mainAgentMemberId: senderInstanceId,
        } as any);
        injectSyncHook('provided', { TOKEN: SENTINEL });

        const env = await service.secretCommand(ctx, secretArgs());

        expect(env.status).toBe('succeeded');
        // 放行的前提仍是「值由用户提供」：secret_input 问题照常创建。
        expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(
          1,
        );
        // 发起者身份透传给 questions 域（第二道门据此判定是否放行）。
        expect(questionsService.createSecretForPlatform).toHaveBeenCalledWith(
          taskId,
          expect.anything(),
          expect.objectContaining({ requesterInstanceId: senderInstanceId }),
        );
        expect(workerClient.runSecretCommand).toHaveBeenCalledTimes(1);
      });

      it('与托管模式解耦：managedMode on/off 都能发起成功，且恒向用户弹窗（用户决策 2026-09-29）', async () => {
        for (const managedMode of [true, false]) {
          setupSecret();
          prisma.team.findUnique.mockResolvedValue({
            managedMode,
            mainAgentMemberId: 'tmm_main_1',
          } as any);
          injectSyncHook('provided', { TOKEN: SENTINEL });
          const env = await service.secretCommand(ctx, secretArgs());
          expect(env.status).toBe('succeeded');
          expect(
            questionsService.createSecretForPlatform,
          ).toHaveBeenCalledTimes(1);
          questionsService.createSecretForPlatform.mockClear();
        }
      });

      it('发起人不是团队主 Agent 也照常受理（托管门已整块移除）', async () => {
        setupSecret();
        prisma.team.findUnique.mockResolvedValue({
          managedMode: true,
          mainAgentMemberId: 'tmm_someone_else',
        } as any);
        injectSyncHook('provided', { TOKEN: SENTINEL });
        const env = await service.secretCommand(ctx, secretArgs());
        expect(env.status).toBe('succeeded');
        expect(questionsService.createSecretForPlatform).toHaveBeenCalledTimes(
          1,
        );
      });
    });

    describe('is_0000000001 问题 3：超时语义可判定（跑没跑 / 断在哪层）', () => {
      it('envelope 恒带 disposition + timeoutLayer（succeeded → executed/null）', async () => {
        setupSecret();
        injectSyncHook('provided', { TOKEN: SENTINEL });
        const env = await service.secretCommand(ctx, secretArgs());
        expect(env).toMatchObject({
          status: 'succeeded',
          disposition: SECRET_COMMAND_DISPOSITION.EXECUTED,
          timeoutLayer: null,
        });
      });

      it('用户取消 → not_executed（服务端确定没跑），timeoutLayer 恒 null', async () => {
        setupSecret();
        injectSyncHook('cancelled', null);
        const env = await service.secretCommand(ctx, secretArgs());
        expect(env).toMatchObject({
          status: 'cancelled',
          disposition: SECRET_COMMAND_DISPOSITION.NOT_EXECUTED,
          timeoutLayer: null,
        });
        expect(workerClient.runSecretCommand).not.toHaveBeenCalled();
      });

      it('命令被进程组超时杀掉 → executed + timeoutLayer=command_exec（区分「跑了但超时」）', async () => {
        setupSecret();
        injectSyncHook('provided', { TOKEN: SENTINEL });
        workerClient.runSecretCommand.mockResolvedValue(
          workerResult({ status: 'timeout', exitCode: null, timedOut: true }),
        );
        const env = await service.secretCommand(ctx, secretArgs());
        expect(env).toMatchObject({
          status: 'timeout',
          timedOut: true,
          disposition: SECRET_COMMAND_DISPOSITION.EXECUTED,
          timeoutLayer: SECRET_COMMAND_TIMEOUT_LAYER.COMMAND_EXEC,
        });
      });

      it('409 报文带上一次在飞请求的实时状态 + 禁止立即重发（假超时后盲目重试的护栏）', async () => {
        setupSecret();
        const hook = captureHook();
        const first = service.secretCommand(ctx, secretArgs());
        await tick();

        const err = await service.secretCommand(ctx, secretArgs()).then(
          () => undefined,
          (e: unknown) => e as { getResponse(): { message?: string } },
        );
        const message = err?.getResponse().message ?? '';
        expect(err?.getResponse()).toMatchObject({
          code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_CONFLICT,
        });
        // 可诊断：requestId / 阶段 / 已持续秒数 / 层次标识。
        expect(message).toMatch(/secmd_[0-9a-f-]{36}/);
        expect(message).toContain('等待用户填写敏感值');
        expect(message).toMatch(/已持续 \d+s/);
        expect(message).toContain('server_hold');
        // 处置规则必须写在报文里（调用方只看得到这条）。
        expect(message).toContain('禁止立即重发');
        expect(message).toContain('先复核目标状态');
        expect(message).not.toContain(SENTINEL);

        await hook.fire('provided', { TOKEN: SENTINEL });
        await tick();
        await first;
      });

      it('工具描述写明「超时≠失败 / 禁止立即重发 / disposition 才是执行事实」', () => {
        const tool = buildPlatformMcpTools(service).find(
          (candidate) => candidate.name === 'secret_command',
        );
        const description = tool?.description ?? '';
        expect(description).toContain('-32001');
        expect(description).toContain('禁止立即重发');
        expect(description).toContain('先复核目标状态');
        expect(description).toContain('disposition');
        // 层次表必须出现在模型可见的描述里。
        for (const spec of layerBudgetTable()) {
          expect(description).toContain(spec.layer);
        }
      });
    });

    describe('is_0000000001 问题 4：各层超时生效值与层次标识可诊断', () => {
      it('层表逐项可对账：总预算 = 输入 + 命令上限 + 请求裕量 + 传输裕量', () => {
        expect(SECRET_COMMAND_SERVER_MAX_BUDGET_MS).toBe(
          SECRET_COMMAND_INPUT_BUDGET_MS +
            SECRET_COMMAND_MAX_TIMEOUT_SEC * 1000 +
            SECRET_COMMAND_REQUEST_SLACK_MS,
        );
        expect(SECRET_COMMAND_TOTAL_BUDGET_MS).toBe(
          SECRET_COMMAND_SERVER_MAX_BUDGET_MS +
            SECRET_COMMAND_TRANSPORT_MARGIN_MS,
        );
        // 客户端下限必须覆盖总预算，否则先于服务端终态掐断 → 假失败。
        expect(SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS).toBeGreaterThanOrEqual(
          SECRET_COMMAND_TOTAL_BUDGET_MS,
        );
      });

      it('层表 6 层齐全，且只有 input_budget 声明「服务端不会仍在执行」', () => {
        const table = layerBudgetTable();
        expect(table.map((s) => s.layer)).toEqual([
          SECRET_COMMAND_TIMEOUT_LAYER.GATEWAY,
          SECRET_COMMAND_TIMEOUT_LAYER.CLIENT_WAIT,
          SECRET_COMMAND_TIMEOUT_LAYER.SERVER_HOLD,
          SECRET_COMMAND_TIMEOUT_LAYER.INPUT_BUDGET,
          SECRET_COMMAND_TIMEOUT_LAYER.COMMAND_EXEC,
          SECRET_COMMAND_TIMEOUT_LAYER.WORKER_REQUEST,
        ]);
        expect(
          table.filter((s) => !s.serverMayStillRun).map((s) => s.layer),
        ).toEqual([SECRET_COMMAND_TIMEOUT_LAYER.INPUT_BUDGET]);
        expect(
          table.every((s) => s.effective.length > 0 && s.owner.length > 0),
        ).toBe(true);
      });

      it('层标签带序号（layer=i/6:name），序数由外到内', () => {
        expect(
          secretCommandLayerTag(SECRET_COMMAND_TIMEOUT_LAYER.GATEWAY),
        ).toBe('layer=1/6:gateway');
        expect(
          secretCommandLayerTag(SECRET_COMMAND_TIMEOUT_LAYER.WORKER_REQUEST),
        ).toBe('layer=6/6:worker_request');
      });

      it('预算自述头含各层实际生效值（机器可读，驱动方按它配客户端超时）', () => {
        const header = secretCommandBudgetHeaderValue();
        expect(header).toContain(`total=${SECRET_COMMAND_TOTAL_BUDGET_MS}`);
        expect(header).toContain(
          `server_max=${SECRET_COMMAND_SERVER_MAX_BUDGET_MS}`,
        );
        expect(header).toContain(
          `client_floor=${SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS}`,
        );
        expect(header).toContain(
          `input_budget=${SECRET_COMMAND_INPUT_BUDGET_MS}`,
        );
        expect(header).toContain(
          `worker_slack=${SECRET_COMMAND_REQUEST_SLACK_MS}`,
        );
      });

      // 跨包契约：worker 侧常量与 server 侧同值。两侧分处两个 npm 包、无法互相
      // import，只能读源码字面量对账；因此本条**依赖仓库里有 worker/ 目录**。
      // 「只 clone server/」的本地环境读不到该文件 → 守卫 + skip（不拖垮整个 spec）。
      // 注意：这不是 CI 修复——ci.yml:27/54/69 是裸 actions/checkout@v4、无 paths/
      // sparse-checkout，server job 拿的是全仓，worker/src/resources/injector.ts
      // 存在，本条在 CI 里照常执行。降级后的漂移兜底见 T17。
      /**
       * ⚠️ 扫描 worker/src/resources 下**全部** .ts，而不是钉死 injector.ts。
       *
       * 原因（2026-11-21 CI 实测）：该常量原本就定义在 injector.ts 里，后来被抽到
       * `mcp-servers-record.ts`（dsh 也要用，避免为一个类型 import 整个 opencode
       * 注入器链），injector.ts 只留 re-export。于是原先按单文件匹配的正则虽然仍能
       * 命中标识符（re-export 行里出现），但捕获组拿不到数字 ⇒ `Number(undefined)`
       * = NaN ⇒ 断言失败。本测试的**意图**是"两侧数值不漂移"，与常量放在哪个文件无关，
       * 故改为按目录扫描（取**第一处有字面量定义**的文件）。
       */
      const WORKER_RESOURCES_REL = '../../../worker/src/resources';
      const workerResourcesDir = path.resolve(__dirname, WORKER_RESOURCES_REL);
      const hasWorkerInjector = fs.existsSync(workerResourcesDir);
      const crossPackageIt = hasWorkerInjector ? it : it.skip;
      crossPackageIt(
        '跨包契约：worker 注入的客户端超时下限与 server 侧同值（防漂移）',
        () => {
          // 找**带字面量定义**的那一处（`= 900_000`），跳过纯 re-export
          // （`export { VTEAM_MCP_TIMEOUT_FLOOR_MS } from './x'` 里没有 `=` 和数字）。
          const sources = fs
            .readdirSync(workerResourcesDir)
            .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
            .map((f) => ({
              file: f,
              text: fs.readFileSync(path.join(workerResourcesDir, f), 'utf8'),
            }));
          const hit = sources
            .map(({ file, text }) => ({
              file,
              text,
              m: /VTEAM_MCP_TIMEOUT_FLOOR_MS\s*=\s*([\d_]+)/.exec(text),
            }))
            .find((x) => x.m !== null);
          const floor = hit?.m ?? null;
          const injectorSource = hit?.text ?? '';
          // 两侧值都打进断言消息：漂移时能直接看出是哪一侧变了、原文怎么写的
          // （源码字面量带下划线分隔，如 900_000，故按数值比、原样留档）。
          expect({
            matchedLiteral: floor?.[1] ?? null,
            matched: Number(floor?.[1].replace(/_/g, '')),
            server: SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS,
          }).toEqual({
            matchedLiteral: floor?.[1] ?? null,
            matched: SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS,
            server: SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS,
          });
        },
      );
      if (!hasWorkerInjector) {
        // 让「本条被跳过」这件事在输出里可见，而不是静默少跑一条。
        // eslint-disable-next-line no-console
        console.warn(
          `[skip] 跨包契约测试未执行：缺少 ${WORKER_RESOURCES_REL}` +
            `（server 侧下限 ${SECRET_COMMAND_CLIENT_TIMEOUT_FLOOR_MS}ms 未经跨包对账）`,
        );
      }

      it('503 报文带层次标识（区分命令超时与 server→worker 链路失败）', async () => {
        setupSecret();
        injectSyncHook('provided', { TOKEN: SENTINEL });
        workerClient.runSecretCommand.mockRejectedValue(
          new WorkerUnavailableException(workerId, 'socket hang up', 503),
        );
        const err = await service.secretCommand(ctx, secretArgs()).then(
          () => undefined,
          (e: unknown) => e as { getResponse(): { message?: string } },
        );
        const message = err?.getResponse().message ?? '';
        expect(err?.getResponse()).toMatchObject({
          code: PLATFORM_MCP_ERRORS.SECRET_COMMAND_UNAVAILABLE,
        });
        expect(message).toContain('worker_request');
        expect(message).toContain('layer=6/6');
        // 命令超时与请求超时的差值可从报文直接读出。
        expect(message).toContain('65000ms');
        expect(message).not.toContain(SENTINEL);
      });
    });
  });
});

/**
 * my_groups（2026-11-16 用户需求）：agent 被问「你能看到几个群」时没有工具可枚举，
 * 只能回答「没有提供列出全部群聊的工具」。本工具列出**我**所属的全部团队群聊。
 */
describe('PlatformMcpService.myGroups', () => {
  const build = (prisma: any) =>
    new PlatformMcpService(
      prisma,
      { emit: jest.fn() } as any,
      { nextId: jest.fn().mockResolvedValue('m_1') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('按 memberId 展开该成员的全部席位，并带出群聊频道 id', async () => {
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(null) },
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tmm_1',
          alias: '平台管理',
          seq: 1,
          teamId: 'tm_1',
          memberId: 'mbr_1',
        }),
        findMany: jest.fn().mockResolvedValue([
          { id: 'tmm_1', alias: '平台管理', seq: 1, teamId: 'tm_1' },
          { id: 'tmm_2', alias: '平台管理', seq: 2, teamId: 'tm_2' },
        ]),
      },
      team: {
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => ({
          name: where.id === 'tm_1' ? '团队A' : '团队B',
        })),
      },
      chatChannel: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => ({
          id: where.teamId === 'tm_1' ? 'c_1' : 'c_2',
        })),
      },
    };
    const svc = build(prisma);
    const res = await svc.myGroups(
      { workerId: 'w_1' },
      { selfInstanceId: 'tmm_1' },
    );
    expect(res.groups).toEqual([
      {
        teamId: 'tm_1',
        teamName: '团队A',
        seatId: 'tmm_1',
        alias: '平台管理',
        seq: 1,
        groupChannelId: 'c_1',
      },
      {
        teamId: 'tm_2',
        teamName: '团队B',
        seatId: 'tmm_2',
        alias: '平台管理',
        seq: 2,
        groupChannelId: 'c_2',
      },
    ]);
  });

  it('不传 selfInstanceId → 按 worker 最近会话的席位推断', async () => {
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue({ teamMemberId: 'tmm_9' }),
        // resolveCallerSeat：按 worker 会话推断身份
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 's_9', teamMemberId: 'tmm_9' }]),
      },
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tmm_9',
          alias: 'A',
          seq: 1,
          teamId: 'tm_9',
          memberId: 'mbr_9',
        }),
        findFirst: jest.fn().mockResolvedValue({ id: 'tmm_9' }),
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'tmm_9', alias: 'A', seq: 1, teamId: 'tm_9' },
          ]),
      },
      team: { findUnique: jest.fn().mockResolvedValue({ name: 'T9' }) },
      chatChannel: { findFirst: jest.fn().mockResolvedValue({ id: 'c_9' }) },
    };
    const svc = build(prisma);
    const res = await svc.myGroups({ workerId: 'w_1' }, {});
    // myGroups 自己按 worker 最近会话（findFirst）推断身份，不经 resolveCallerSeat
    expect(prisma.session.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workerId: 'w_1' }),
      }),
    );
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].seatId).toBe('tmm_9');
  });

  it('推断不出身份 → 报错并提示显式传 selfInstanceId', async () => {
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = build(prisma);
    await expect(svc.myGroups({ workerId: 'w_1' }, {})).rejects.toThrow(
      /selfInstanceId/,
    );
  });
});

/**
 * `resolveMemberBySession`（2026-11-17）：`selfSessionId` 的解析器。
 *
 * 背景：worker 写 `opencode.json` 时注入的 `x-worker-id` 是 **worker 级常量**（写配置那刻
 * 还没有会话），opencode 上游也不向 MCP 透传 session id（#6279/#45997 未实现）
 * ⇒ 会话级身份只能由 agent 带进来，平台据此按会话反查成员。
 */
describe('PlatformMcpService.resolveMemberBySession', () => {
  const buildSvc = (prisma: Record<string, any>) =>
    new PlatformMcpService(
      prisma as any,
      { emit: jest.fn() } as any,
      { nextId: jest.fn().mockResolvedValue('m_1') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('平台会话主键（s_）→ 直接按 sessions.id 查，返回其 memberId', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: 'mbr_1',
          teamMemberId: 'tmm_1',
        }),
      },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn() },
    };
    const out = await buildSvc(prisma).resolveMemberBySession('s_1');
    expect(prisma.session.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's_1' } }),
    );
    expect(out).toEqual({ sessionId: 's_1', memberId: 'mbr_1', bound: false });
    // 已有 memberId 时不再绕席位表
    expect(prisma.teamMember.findUnique).not.toHaveBeenCalled();
  });

  it('引擎会话 id（ses_）→ 走 instance_ref 反查', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: 'mbr_1',
          teamMemberId: 'tmm_1',
        }),
      },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn() },
    };
    await buildSvc(prisma).resolveMemberBySession('ses_abc');
    expect(prisma.session.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { instanceRef: 'ses_abc' } }),
    );
  });

  it('session.member_id 为空 → 回退 team_member_id 查席位再取成员（member_key 可能为 NULL）', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: null,
          teamMemberId: 'tmm_1',
        }),
      },
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({ memberId: 'mbr_seat' }),
      },
      member: { findUnique: jest.fn() },
    };
    const out = await buildSvc(prisma).resolveMemberBySession('s_1');
    expect(out).toEqual({
      sessionId: 's_1',
      memberId: 'mbr_seat',
      bound: false,
    });
  });

  it('会话不存在 → null（调用方据此给「首次会话请传 selfInstanceId」的提示）', async () => {
    const prisma = {
      session: { findFirst: jest.fn().mockResolvedValue(null) },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn() },
    };
    await expect(
      buildSvc(prisma).resolveMemberBySession('s_missing'),
    ).resolves.toBeNull();
  });

  it('会话未绑成员且未给 mbr_ → 不绑定、返回 memberId=null', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: null,
          teamMemberId: null,
        }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn() },
    };
    const out = await buildSvc(prisma).resolveMemberBySession('s_1', {
      bindMemberId: 'tmm_1',
    });
    expect(out).toEqual({ sessionId: 's_1', memberId: null, bound: false });
    expect(prisma.session.update).not.toHaveBeenCalled();
  });

  it('首次会话：未绑成员 + 传 mbr_ → 就地绑定 member_id 与 member_key', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: null,
          teamMemberId: null,
        }),
        findUnique: jest.fn().mockResolvedValue(null), // member_key 未被占用
        update: jest.fn().mockResolvedValue({}),
      },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn().mockResolvedValue({ id: 'mbr_1' }) },
    };
    const out = await buildSvc(prisma).resolveMemberBySession('s_1', {
      bindMemberId: 'mbr_1',
    });
    expect(prisma.session.update).toHaveBeenCalledWith({
      where: { id: 's_1' },
      data: { memberId: 'mbr_1', memberKey: 'mbr_1' },
    });
    expect(out).toEqual({ sessionId: 's_1', memberId: 'mbr_1', bound: true });
  });

  it('member_key 已被其它会话占用 → 只写 member_id（唯一键不冲突）', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_new',
          memberId: null,
          teamMemberId: null,
        }),
        findUnique: jest.fn().mockResolvedValue({ id: 's_other' }),
        update: jest.fn().mockResolvedValue({}),
      },
      teamMember: { findUnique: jest.fn() },
      member: { findUnique: jest.fn().mockResolvedValue({ id: 'mbr_1' }) },
    };
    await buildSvc(prisma).resolveMemberBySession('s_new', {
      bindMemberId: 'mbr_1',
    });
    expect(prisma.session.update).toHaveBeenCalledWith({
      where: { id: 's_new' },
      data: { memberId: 'mbr_1' },
    });
  });
});

/**
 * 回退路径上的成员级身份（2026-11-17）。
 *
 * `selfInstanceId` 现在可能是平台成员 id（mbr_）。回退路径原先直接拿它和会话的
 * `team_member_id` 比字符串，必然判成"冒充" —— 线上表现为 agent 传 mbr_ 反而被拒。
 */
describe('PlatformMcpService.resolveToolCallerWithContext（成员级身份）', () => {
  const buildSvc = (prisma: Record<string, any>) =>
    new PlatformMcpService(
      prisma as any,
      { emit: jest.fn() } as any,
      { nextId: jest.fn().mockResolvedValue('m_1') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('传 mbr_ 且最近会话属于该成员的席位 → 正常解析（不被当成冒充）', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          taskId: null,
          teamId: 'tm_1',
          teamMemberId: 'tmm_1',
          agentId: 'a_1',
          memberId: 'mbr_1',
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      teamMember: {
        // 该成员在 tmm_1 有席位
        findMany: jest.fn().mockResolvedValue([{ id: 'tmm_1' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'tmm_1' }),
        findUnique: jest.fn().mockResolvedValue({ memberId: 'mbr_1' }),
      },
      task: { findUnique: jest.fn().mockResolvedValue({ teamId: 'tm_1' }) },
    };
    const out = await buildSvc(prisma).resolveToolCallerWithContext(
      { workerId: 'w_1' },
      { selfInstanceId: 'mbr_1' },
    );
    expect(out).toMatchObject({ callerId: 'tmm_1', teamId: 'tm_1' });
  });

  it('传 mbr_ 但最近会话属于**别的**成员 → 仍 fail-closed 403', async () => {
    const prisma = {
      session: {
        // 「我自己的会话」查不到（按席位集合过滤）→ 回退到别人的最近会话
        findFirst: jest.fn().mockImplementation(async (q: any) =>
          q?.where?.teamMemberId?.in
            ? null
            : {
                taskId: null,
                teamId: 'tm_1',
                teamMemberId: 'tmm_other',
                agentId: 'a_1',
                memberId: 'mbr_other',
              },
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      teamMember: {
        findMany: jest.fn().mockResolvedValue([{ id: 'tmm_1' }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'tmm_1' }),
        findUnique: jest.fn().mockResolvedValue({ memberId: 'mbr_1' }),
      },
      task: { findUnique: jest.fn().mockResolvedValue({ teamId: 'tm_1' }) },
    };
    await expect(
      buildSvc(prisma).resolveToolCallerWithContext(
        { workerId: 'w_1' },
        { selfInstanceId: 'mbr_1' },
      ),
    ).rejects.toMatchObject({ response: { code: 'PLATFORM_MCP_FORBIDDEN' } });
  });
});

/**
 * `my_groups` 的成员级身份（2026-11-17）。
 *
 * 它是只读白名单工具，控制器不做身份归一 ⇒ 必须自己兼容 `mbr_`。
 * 此前只按 `teamMember.id`（tmm_）查，传成员 id 会直接 404。
 */
describe('PlatformMcpService.myGroups（成员级身份）', () => {
  const buildSvc = (prisma: Record<string, any>) =>
    new PlatformMcpService(
      prisma as any,
      { emit: jest.fn() } as any,
      { nextId: jest.fn().mockResolvedValue('m_1') } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('传 mbr_ → 展开该成员在所有团队的席位（不再按席位 id 查）', async () => {
    const prisma = {
      session: { findFirst: jest.fn() },
      teamMember: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'tmm_1', alias: '跨群成员', seq: 1, teamId: 'tm_1' },
          { id: 'tmm_2', alias: '跨群成员', seq: 2, teamId: 'tm_2' },
        ]),
      },
      team: { findUnique: jest.fn().mockResolvedValue({ name: 'T' }) },
      chatChannel: { findFirst: jest.fn().mockResolvedValue({ id: 'c_1' }) },
    };
    const res = await buildSvc(prisma).myGroups(
      { workerId: 'w_1' },
      { selfInstanceId: 'mbr_1' },
    );
    expect(res.groups.map((g) => g.seatId)).toEqual(['tmm_1', 'tmm_2']);
    // 成员级入参无需回退会话
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
    expect(prisma.teamMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { memberId: 'mbr_1' } }),
    );
  });

  it('传 selfSessionId → 自己解析出成员（只读工具控制器不做归一）', async () => {
    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          memberId: 'mbr_1',
          teamMemberId: 'tmm_1',
        }),
        findMany: jest.fn(),
      },
      teamMember: {
        findUnique: jest.fn(),
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'tmm_1', alias: 'A', seq: 1, teamId: 'tm_1' },
          ]),
      },
      team: { findUnique: jest.fn().mockResolvedValue({ name: 'T' }) },
      chatChannel: { findFirst: jest.fn().mockResolvedValue({ id: 'c_1' }) },
      member: { findUnique: jest.fn() },
    };
    const res = await buildSvc(prisma).myGroups(
      { workerId: 'w_1' },
      { selfSessionId: 's_1' },
    );
    expect(res.groups.map((g) => g.seatId)).toEqual(['tmm_1']);
  });

  it('传 mbr_ 但该成员不在任何团队 → 404 且提示成员维度', async () => {
    const prisma = {
      session: { findFirst: jest.fn() },
      teamMember: { findMany: jest.fn().mockResolvedValue([]) },
      team: { findUnique: jest.fn() },
      chatChannel: { findFirst: jest.fn() },
    };
    await expect(
      buildSvc(prisma).myGroups(
        { workerId: 'w_1' },
        { selfInstanceId: 'mbr_1' },
      ),
    ).rejects.toThrow(/成员 mbr_1 不在任何团队中/);
  });
});

/**
 * 平台反馈工具（platform-feedback：feedback_report / feedback_list 白名单工具）。
 *
 * 白名单 ⇒ controller 不做归属解析/岗位门；handler 内 best-effort 自解析上报者
 * （resolveFeedbackReporter，解析失败不阻断）；taskId/teamId 仅溯源软校验
 * （给了才查存在性，不给不查）；未装配 FeedbackService → 503。
 */
describe('PlatformMcpService.feedbackReport / feedbackList', () => {
  const buildSvc = (
    prisma: Record<string, any>,
    feedbackService?: Record<string, any>,
  ) =>
    new PlatformMcpService(
      prisma as any,
      { nextId: jest.fn().mockResolvedValue('m_1') } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      feedbackService as any,
    );

  const validArgs = {
    category: 'platform_tool',
    target: 'vteam_memory',
    title: 'vteam_memory 报错看不懂',
    content: '现象：报错；复现：level=task；期望：提示合法取值',
  };

  it('未装配 FeedbackService → 503', async () => {
    const svc = buildSvc({});
    await expect(
      svc.feedbackReport({ workerId: 'w_1' }, validArgs),
    ).rejects.toThrow(ServiceUnavailableException);
    await expect(svc.feedbackList({ workerId: 'w_1' }, {})).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('正常上报：解析上报者身份 + 溯源上下文透传 FeedbackService.report', async () => {
    const prisma: any = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's_1',
          teamMemberId: 'tmm_1',
        }),
      },
      teamMember: {
        findUnique: jest.fn().mockResolvedValue({ agentId: 'a_dev' }),
      },
      member: { findUnique: jest.fn() },
      task: { findUnique: jest.fn().mockResolvedValue({ id: 't_1' }) },
      team: { findUnique: jest.fn().mockResolvedValue({ id: 'tm_1' }) },
    };
    const report = jest.fn().mockResolvedValue({
      feedbackId: 'fb_1',
      status: 'created',
    });
    const svc = buildSvc(prisma, { report });
    const res = await svc.feedbackReport(
      { workerId: 'w_1' },
      {
        ...validArgs,
        taskId: 't_1',
        teamId: 'tm_1',
        selfInstanceId: 'tmm_1',
      },
    );

    expect(res).toEqual({ feedbackId: 'fb_1', status: 'created' });
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'platform_tool',
        target: 'vteam_memory',
        taskId: 't_1',
        teamId: 'tm_1',
        sessionId: 's_1',
        createdBy: 'tmm_1',
        sourceAgentId: 'a_dev',
        sourceInstanceId: 'tmm_1',
        sourceType: 'agent',
      }),
    );
  });

  it('身份解析失败（无会话/无席位）不阻断：上报者字段留空照常落库', async () => {
    const prisma: any = {
      session: { findFirst: jest.fn().mockRejectedValue(new Error('db down')) },
    };
    const report = jest.fn().mockResolvedValue({
      feedbackId: 'fb_2',
      status: 'created',
    });
    const svc = buildSvc(prisma, { report });
    const res = await svc.feedbackReport({ workerId: 'w_1' }, validArgs);

    expect(res.status).toBe('created');
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: null,
        createdBy: null,
        sourceAgentId: null,
        sourceInstanceId: null,
      }),
    );
  });

  it('taskId 给了但不存在 → 400 TASK_NOT_FOUND（提示可省略）', async () => {
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(null) },
      task: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const svc = buildSvc(prisma, { report: jest.fn() });
    await expect(
      svc.feedbackReport({ workerId: 'w_1' }, { ...validArgs, taskId: 't_x' }),
    ).rejects.toMatchObject({
      response: { code: PLATFORM_MCP_ERRORS.TASK_NOT_FOUND },
    });
  });

  it('teamId 给了但不存在 → 404', async () => {
    const prisma: any = {
      session: { findFirst: jest.fn().mockResolvedValue(null) },
      task: { findUnique: jest.fn().mockResolvedValue(null) },
      team: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const svc = buildSvc(prisma, { report: jest.fn() });
    await expect(
      svc.feedbackReport({ workerId: 'w_1' }, { ...validArgs, teamId: 'tm_x' }),
    ).rejects.toThrow(/团队不存在/);
  });

  it('feedbackList：过滤参数透传 + limit 收口到 ≤50', async () => {
    const findAll = jest.fn().mockResolvedValue({
      items: [{ id: 'fb_1' }],
      total: 1,
    });
    const svc = buildSvc({}, { findAll });
    const res = await svc.feedbackList(
      { workerId: 'w_1' },
      {
        status: 'new',
        category: 'platform_tool',
        target: 'memory',
        limit: 999,
      },
    );

    expect(res).toEqual({ items: [{ id: 'fb_1' }], total: 1 });
    expect(findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'new',
        category: 'platform_tool',
        target: 'memory',
        page: 1,
        pageSize: 50,
      }),
    );
  });

  it('feedbackList：limit 缺省 20', async () => {
    const findAll = jest.fn().mockResolvedValue({ items: [], total: 0 });
    const svc = buildSvc({}, { findAll });
    await svc.feedbackList({ workerId: 'w_1' }, {});

    expect(findAll).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, pageSize: 20 }),
    );
  });
});
