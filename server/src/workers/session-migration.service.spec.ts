import { Test, TestingModule } from '@nestjs/testing';
import { IdGeneratorService } from '../common/id-generator';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import { PrismaService } from '../prisma/prisma.service';
import { SessionLifecycleService } from './session-lifecycle.service';
import { SessionMigrationService } from './session-migration.service';
import {
  SessionImportConflictError,
  WorkerClient,
  WorkerUnavailableException,
} from './worker.client';

describe('SessionMigrationService', () => {
  let service: SessionMigrationService;
  let prisma: {
    session: {
      findUnique: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    sessionTurn: { findFirst: jest.Mock };
    agentQuestion: { findFirst: jest.Mock };
    worker: { findUnique: jest.Mock };
    sessionMigration: {
      create: jest.Mock;
      update: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
    task: { findUnique: jest.Mock };
    team: { findUnique: jest.Mock };
    taskGroupInstance: {
      updateMany: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let workerClient: {
    exportSession: jest.Mock;
    importSession: jest.Mock;
    getMessages: jest.Mock;
    deleteSession: jest.Mock;
  };
  let idGen: { nextId: jest.Mock; seed: jest.Mock };

  const sessionRow = (overrides: Record<string, unknown> = {}) => ({
    id: 's_1',
    workspaceId: 'ws_default',
    taskId: null,
    teamId: 'tm_1',
    currentTeamId: 'tm_1',
    memberId: 'm_1',
    seatId: 'tmm_1',
    teamMemberId: 'tmm_1',
    currentChannelId: 'c_1',
    workerId: 'w_old',
    instanceRef: 'ses_abc',
    busyState: 'idle',
    migrationLockedAt: null,
    ...overrides,
  });

  const makeWorker = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    status: 'online',
    opencodeVersion: '2.4.5',
    capabilities: { engine: 'opencode' },
    ...overrides,
  });

  const params = (overrides: Record<string, unknown> = {}) => ({
    session: {
      id: 's_1',
      workerId: 'w_old',
      instanceRef: 'ses_abc',
      busyState: 'idle',
    },
    targetWorkerId: 'w_new',
    trigger: 'preference' as const,
    ...overrides,
  });

  const exportPayload = {
    data: {
      info: { id: 'ses_abc' },
      messages: [{ info: { id: 'msg_1' } }, { info: { id: 'msg_2' } }],
    },
    messageCount: 2,
    byteSize: 123,
  };

  let savedFlag: string | undefined;
  const originalRows: { session: Record<string, unknown> } = {
    session: sessionRow(),
  };

  beforeEach(async () => {
    savedFlag = process.env.SESSION_MIGRATION_ENABLED;
    process.env.SESSION_MIGRATION_ENABLED = 'true';

    prisma = {
      session: {
        findUnique: jest.fn().mockResolvedValue(originalRows.session),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      sessionTurn: { findFirst: jest.fn().mockResolvedValue(null) },
      agentQuestion: { findFirst: jest.fn().mockResolvedValue(null) },
      worker: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'w_old'
            ? makeWorker('w_old')
            : where.id === 'w_new'
              ? makeWorker('w_new')
              : null,
        ),
      },
      sessionMigration: {
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      task: { findUnique: jest.fn().mockResolvedValue(null) },
      team: {
        findUnique: jest.fn().mockResolvedValue({ workspaceId: 'ws_default' }),
      },
      taskGroupInstance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'ti_0000000001' }),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));

    workerClient = {
      exportSession: jest.fn().mockResolvedValue(exportPayload),
      importSession: jest
        .fn()
        .mockResolvedValue({ sessionId: 'ses_abc', messageCount: 2 }),
      getMessages: jest.fn(),
      deleteSession: jest.fn().mockResolvedValue({ deleted: true }),
    };
    idGen = {
      nextId: jest
        .fn()
        .mockImplementation(async (prefix: string) =>
          prefix === 'sm' ? 'sm_0000000001' : 'ti_0000000001',
        ),
      seed: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionMigrationService,
        SessionLifecycleService,
        { provide: PrismaService, useValue: prisma },
        { provide: WorkerClient, useValue: workerClient },
        { provide: IdGeneratorService, useValue: idGen },
      ],
    }).compile();

    service = module.get<SessionMigrationService>(SessionMigrationService);
  });

  afterEach(() => {
    if (savedFlag === undefined) delete process.env.SESSION_MIGRATION_ENABLED;
    else process.env.SESSION_MIGRATION_ENABLED = savedFlag;
  });

  describe('gates', () => {
    it('flag 未开启 → disabled（不查库）', async () => {
      delete process.env.SESSION_MIGRATION_ENABLED;
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({
        migrated: false,
        reason: 'disabled',
        sessionId: 's_1',
        sourceWorkerId: 'w_old',
        targetWorkerId: 'w_new',
      });
      expect(prisma.session.findUnique).not.toHaveBeenCalled();
    });

    it('源/目标相同 → same_worker', async () => {
      const res = await service.migrateIfNeeded(
        params({ targetWorkerId: 'w_old' }),
      );
      expect(res).toMatchObject({ migrated: false, reason: 'same_worker' });
    });

    it('instanceRef 为 pending → no_instance_ref', async () => {
      const res = await service.migrateIfNeeded({
        ...params(),
        session: {
          id: 's_1',
          workerId: 'w_old',
          instanceRef: 'pending',
          busyState: 'idle',
        },
      });
      expect(res).toMatchObject({ migrated: false, reason: 'no_instance_ref' });
    });

    it('busyState=running → busy', async () => {
      const res = await service.migrateIfNeeded({
        ...params(),
        session: {
          id: 's_1',
          workerId: 'w_old',
          instanceRef: 'ses_abc',
          busyState: 'running',
        },
      });
      expect(res).toMatchObject({ migrated: false, reason: 'busy' });
    });

    it('存在 running session_turns 行 → busy', async () => {
      prisma.sessionTurn.findFirst.mockResolvedValue({ id: 'st_1' });
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({ migrated: false, reason: 'busy' });
      expect(workerClient.exportSession).not.toHaveBeenCalled();
    });

    it('存在未解决 agent_questions → pending_questions', async () => {
      prisma.agentQuestion.findFirst.mockResolvedValue({ id: 'q_1' });
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({
        migrated: false,
        reason: 'pending_questions',
      });
      expect(prisma.agentQuestion.findFirst).toHaveBeenCalledWith({
        where: { sessionId: 's_1', status: 'pending' },
        select: { id: true },
      });
    });

    it('源 worker 离线 → source_offline', async () => {
      prisma.worker.findUnique.mockImplementation(
        async ({ where }: { where: { id: string } }) =>
          where.id === 'w_old'
            ? makeWorker('w_old', { status: 'offline' })
            : makeWorker('w_new'),
      );
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({ migrated: false, reason: 'source_offline' });
    });

    it('目标 worker 非 opencode 引擎 → not_opencode', async () => {
      prisma.worker.findUnique.mockImplementation(
        async ({ where }: { where: { id: string } }) =>
          where.id === 'w_old'
            ? makeWorker('w_old')
            : makeWorker('w_new', { capabilities: { engine: 'dsh' } }),
      );
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({ migrated: false, reason: 'not_opencode' });
    });

    it('opencodeVersion 不一致 → degraded（不发起迁移）', async () => {
      prisma.worker.findUnique.mockImplementation(
        async ({ where }: { where: { id: string } }) =>
          where.id === 'w_old'
            ? makeWorker('w_old')
            : makeWorker('w_new', { opencodeVersion: '2.4.6' }),
      );
      const res = await service.migrateIfNeeded(params());
      expect(res).toMatchObject({ migrated: false, reason: 'degraded' });
      expect(res.error).toContain('opencodeVersion');
      expect(workerClient.exportSession).not.toHaveBeenCalled();
    });
  });

  it('锁争用（updateMany count=0）→ locked，不创建迁移记录', async () => {
    prisma.session.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await service.migrateIfNeeded(params());
    expect(res).toMatchObject({ migrated: false, reason: 'locked' });
    expect(prisma.sessionMigration.create).not.toHaveBeenCalled();
    expect(workerClient.exportSession).not.toHaveBeenCalled();
  });

  it('锁抢占条件包含陈旧锁回收（migrationLockedAt < now - TTL）', async () => {
    await service.migrateIfNeeded(params());
    const claim = prisma.session.updateMany.mock.calls[0][0];
    expect(claim.where.id).toBe('s_1');
    expect(claim.where.busyState).toEqual({ not: 'running' });
    const or = claim.where.OR as Array<Record<string, any>>;
    expect(or[0]).toEqual({ migrationLockedAt: null });
    expect(or[1].migrationLockedAt.lt).toBeInstanceOf(Date);
    expect(claim.data.migrationLockedAt).toBeInstanceOf(Date);
  });

  it('happy path：export→import→rebind（instanceRef 不变、TaskGroupInstance 重绑）→bound→清理源会话', async () => {
    const events: string[] = [];
    prisma.session.update.mockImplementation(async () => {
      events.push('rebind:session.update');
      return {};
    });
    workerClient.importSession.mockImplementation(async () => {
      events.push('import');
      return { sessionId: 'ses_abc', messageCount: 2 };
    });
    workerClient.deleteSession.mockImplementation(async () => {
      events.push('source:delete');
      return { deleted: true };
    });

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: true,
      sessionId: 's_1',
      sourceWorkerId: 'w_old',
      targetWorkerId: 'w_new',
      instanceRef: 'ses_abc',
      migrationId: 'sm_0000000001',
    });

    // export 调用（sanitize:false，源 worker）
    expect(workerClient.exportSession).toHaveBeenCalledWith(
      { id: 'w_old', capabilities: { engine: 'opencode' } },
      'ses_abc',
      { sanitize: false },
    );

    // migration 记录：元数据 + sha256/bytes/messageCount
    const createArg = prisma.sessionMigration.create.mock.calls[0][0].data;
    expect(createArg).toMatchObject({
      id: 'sm_0000000001',
      sessionId: 's_1',
      trigger: 'preference',
      status: 'pending',
      oldWorkerId: 'w_old',
      oldInstanceRef: 'ses_abc',
      memberId: 'm_1',
      seatId: 'tmm_1',
      teamId: 'tm_1',
      channelId: 'c_1',
    });
    const statuses = prisma.sessionMigration.update.mock.calls.map(
      (c) => c[0].data.status,
    );
    expect(statuses).toEqual(
      expect.arrayContaining(['exported', 'imported', 'bound']),
    );
    const exportedPatch = prisma.sessionMigration.update.mock.calls.find(
      (c) => c[0].data.status === 'exported',
    )[0].data;
    expect(exportedPatch.transcriptBytes).toBe(123);
    expect(exportedPatch.messageCount).toBe(2);
    expect(exportedPatch.checksum).toMatch(/^[0-9a-f]{64}$/);

    // import 目录镜像 dispatcher（默认空间 /data/vteam-worker/teams/tm_1）
    expect(workerClient.importSession).toHaveBeenCalledWith(
      { id: 'w_new', capabilities: { engine: 'opencode' } },
      exportPayload.data,
      '/data/vteam-worker/teams/tm_1',
    );

    // 重绑：旧实例软删 + 新实例落库，Session.workerId 变、instanceRef 不变
    expect(prisma.taskGroupInstance.updateMany).toHaveBeenCalledWith({
      where: {
        teamId: 'tm_1',
        teamMemberId: 'tmm_1',
        workerId: 'w_old',
        instanceId: 'ses_abc',
        removedAt: null,
      },
      data: { removedAt: expect.any(Date) },
    });
    expect(prisma.taskGroupInstance.create).toHaveBeenCalledWith({
      data: {
        id: 'ti_0000000001',
        taskId: null,
        teamId: 'tm_1',
        teamMemberId: 'tmm_1',
        workerId: 'w_new',
        instanceId: 'ses_abc',
      },
    });
    expect(prisma.session.update).toHaveBeenCalledWith({
      where: { id: 's_1' },
      data: {
        workerId: 'w_new',
        instanceRef: 'ses_abc',
        migrationLockedAt: null,
      },
    });

    // 源会话删除在 rebind 之后
    expect(workerClient.deleteSession).toHaveBeenCalledWith(
      { id: 'w_old', capabilities: { engine: 'opencode' } },
      'ses_abc',
    );
    expect(events.indexOf('import')).toBeLessThan(
      events.indexOf('rebind:session.update'),
    );
    expect(events.indexOf('rebind:session.update')).toBeLessThan(
      events.indexOf('source:delete'),
    );

    // 锁最终释放
    const release = prisma.session.updateMany.mock.calls.find(
      (c) => c[0].data?.migrationLockedAt === null,
    );
    expect(release).toBeDefined();
  });

  it('import 409 且目标消息数一致 → 幂等成功继续重绑', async () => {
    workerClient.importSession.mockRejectedValue(
      new SessionImportConflictError('w_new', 'ses_abc', 'already exists'),
    );
    workerClient.getMessages.mockResolvedValue([
      { info: { id: 'msg_1' } },
      { info: { id: 'msg_2' } },
    ]);

    const res = await service.migrateIfNeeded(params());

    expect(res.migrated).toBe(true);
    expect(workerClient.getMessages).toHaveBeenCalledWith(
      { id: 'w_new', capabilities: { engine: 'opencode' } },
      'ses_abc',
      { limit: 3 },
    );
    expect(prisma.session.update).toHaveBeenCalledWith({
      where: { id: 's_1' },
      data: {
        workerId: 'w_new',
        instanceRef: 'ses_abc',
        migrationLockedAt: null,
      },
    });
    // 幂等分支不删除目标副本，只在重绑后清理源会话
    expect(workerClient.deleteSession).toHaveBeenCalledTimes(1);
    expect(workerClient.deleteSession).toHaveBeenCalledWith(
      { id: 'w_old', capabilities: { engine: 'opencode' } },
      'ses_abc',
    );
  });

  it('import 409 目标消息数不一致 → 删除陈旧目标后重试 import 成功 → 迁移成功并重绑', async () => {
    const events: string[] = [];
    workerClient.importSession
      .mockRejectedValueOnce(
        new SessionImportConflictError('w_new', 'ses_abc', 'already exists'),
      )
      .mockImplementationOnce(async () => {
        events.push('import:retry');
        return { sessionId: 'ses_abc', messageCount: 2 };
      });
    workerClient.getMessages.mockResolvedValue([{ info: { id: 'msg_1' } }]);
    workerClient.deleteSession.mockImplementation(async () => {
      events.push('target:delete');
      return { deleted: true };
    });

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: true,
      sessionId: 's_1',
      sourceWorkerId: 'w_old',
      targetWorkerId: 'w_new',
      instanceRef: 'ses_abc',
      migrationId: 'sm_0000000001',
    });
    expect(workerClient.importSession).toHaveBeenCalledTimes(2);
    expect(workerClient.deleteSession).toHaveBeenNthCalledWith(
      1,
      { id: 'w_new', capabilities: { engine: 'opencode' } },
      'ses_abc',
    );
    expect(workerClient.deleteSession).toHaveBeenNthCalledWith(
      2,
      { id: 'w_old', capabilities: { engine: 'opencode' } },
      'ses_abc',
    );
    expect(events.indexOf('target:delete')).toBeLessThan(
      events.indexOf('import:retry'),
    );
    expect(prisma.session.update).toHaveBeenCalledWith({
      where: { id: 's_1' },
      data: {
        workerId: 'w_new',
        instanceRef: 'ses_abc',
        migrationLockedAt: null,
      },
    });
    const statuses = prisma.sessionMigration.update.mock.calls.map(
      (c) => c[0].data.status,
    );
    expect(statuses).toEqual(expect.arrayContaining(['imported', 'bound']));
  });

  it('import 409 目标消息数不一致 → 删除陈旧目标后重试仍失败 → import_failed', async () => {
    workerClient.importSession.mockRejectedValue(
      new SessionImportConflictError('w_new', 'ses_abc', 'already exists'),
    );
    workerClient.getMessages.mockResolvedValue([{ info: { id: 'msg_1' } }]);

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: false,
      reason: 'import_failed',
      migrationId: 'sm_0000000001',
    });
    expect(workerClient.importSession).toHaveBeenCalledTimes(2);
    expect(workerClient.deleteSession).toHaveBeenCalledTimes(1);
    expect(workerClient.deleteSession).toHaveBeenCalledWith(
      { id: 'w_new', capabilities: { engine: 'opencode' } },
      'ses_abc',
    );
    expect(prisma.session.update).not.toHaveBeenCalled();
    const failed = prisma.sessionMigration.update.mock.calls.find(
      (c) => c[0].data.status === 'failed',
    );
    expect(failed).toBeDefined();
  });

  it('import 409 目标消息数不一致且删除陈旧目标失败 → import_failed，不重试 import', async () => {
    workerClient.importSession.mockRejectedValue(
      new SessionImportConflictError('w_new', 'ses_abc', 'already exists'),
    );
    workerClient.getMessages.mockResolvedValue([{ info: { id: 'msg_1' } }]);
    workerClient.deleteSession.mockRejectedValue(new Error('delete HTTP 500'));

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: false,
      reason: 'import_failed',
      migrationId: 'sm_0000000001',
    });
    expect(workerClient.importSession).toHaveBeenCalledTimes(1);
    expect(prisma.session.update).not.toHaveBeenCalled();
    const failed = prisma.sessionMigration.update.mock.calls.find(
      (c) => c[0].data.status === 'failed',
    );
    expect(failed).toBeDefined();
  });

  it('export 源不可达 → degraded，不 import/不重绑', async () => {
    workerClient.exportSession.mockRejectedValue(
      new WorkerUnavailableException('w_old', 'socket hang up'),
    );

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: false,
      reason: 'degraded',
      migrationId: 'sm_0000000001',
    });
    const degraded = prisma.sessionMigration.update.mock.calls.find(
      (c) => c[0].data.status === 'degraded',
    );
    expect(degraded).toBeDefined();
    expect(workerClient.importSession).not.toHaveBeenCalled();
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(
      prisma.session.updateMany.mock.calls.some(
        (c) => c[0].data?.migrationLockedAt === null,
      ),
    ).toBe(true);
  });

  it('export 404（源会话不存在）→ degraded', async () => {
    workerClient.exportSession.mockRejectedValue(
      new WorkerUnavailableException(
        'w_old',
        'export HTTP 404',
        404,
        'SESSION_NOT_FOUND',
      ),
    );
    const res = await service.migrateIfNeeded(params());
    expect(res).toMatchObject({ migrated: false, reason: 'degraded' });
  });

  it('import 失败 → failed，原绑定不动并释放锁', async () => {
    workerClient.importSession.mockRejectedValue(
      new WorkerUnavailableException('w_new', 'import HTTP 500', 500),
    );

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({
      migrated: false,
      reason: 'import_failed',
      migrationId: 'sm_0000000001',
    });
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(workerClient.deleteSession).not.toHaveBeenCalled();
    expect(
      prisma.sessionMigration.update.mock.calls.find(
        (c) => c[0].data.status === 'failed',
      ),
    ).toBeDefined();
    expect(
      prisma.session.updateMany.mock.calls.some(
        (c) => c[0].data?.migrationLockedAt === null,
      ),
    ).toBe(true);
  });

  it('bind 阶段失败 → bind_failed + rolled_back，不删源会话', async () => {
    prisma.session.update.mockRejectedValue(new Error('db conflict'));

    const res = await service.migrateIfNeeded(params());

    expect(res).toMatchObject({ migrated: false, reason: 'bind_failed' });
    expect(workerClient.deleteSession).not.toHaveBeenCalled();
    expect(
      prisma.sessionMigration.update.mock.calls.find(
        (c) => c[0].data.status === 'rolled_back',
      ),
    ).toBeDefined();
  });

  it('taskId 非空时目录镜像 dispatcher：<root>/tasks/<taskId>（带 task.workspaceId 空间规则）', async () => {
    prisma.session.findUnique.mockResolvedValue(
      sessionRow({ taskId: 't_1', teamId: 'tm_1' }),
    );
    prisma.task.findUnique.mockResolvedValue({ workspaceId: 'ws_default' });
    await service.migrateIfNeeded(params());
    expect(workerClient.importSession.mock.calls[0][2]).toBe(
      '/data/vteam-worker/tasks/t_1',
    );
  });

  describe('sm 主键续号与冲突恢复', () => {
    it('onModuleInit 按库内 sm_ 最大序号 seed idGen（空表不 seed）', async () => {
      prisma.sessionMigration.findMany.mockResolvedValue([
        { id: 'sm_0000000005' },
      ]);
      const realIdGen = new IdGeneratorService();
      const svc = new SessionMigrationService(
        prisma as any,
        workerClient as any,
        {} as any,
        realIdGen,
      );

      await svc.onModuleInit();
      expect(prisma.sessionMigration.findMany).toHaveBeenCalledWith({
        where: { id: { startsWith: 'sm_' } },
        select: { id: true },
      });
      expect(await realIdGen.nextId('sm')).toBe('sm_0000000006');

      // 空表：不 seed，维持从 1 开始
      prisma.sessionMigration.findMany.mockResolvedValue([]);
      const emptyIdGen = new IdGeneratorService();
      const svcEmpty = new SessionMigrationService(
        prisma as any,
        workerClient as any,
        {} as any,
        emptyIdGen,
      );
      await svcEmpty.onModuleInit();
      expect(await emptyIdGen.nextId('sm')).toBe('sm_0000000001');
    });

    it('首次 create 撞 P2002 → resync 后续号重试成功，不误标既有行为 failed', async () => {
      prisma.sessionMigration.findMany.mockResolvedValue([
        { id: 'sm_0000000005' },
      ]);
      prisma.sessionMigration.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockResolvedValueOnce({});
      idGen.nextId
        .mockResolvedValueOnce('sm_0000000001')
        .mockResolvedValueOnce('sm_0000000006')
        .mockResolvedValue('sm_0000000006');

      const res = await service.migrateIfNeeded(params());

      expect(res).toMatchObject({
        migrated: true,
        migrationId: 'sm_0000000006',
      });
      expect(prisma.sessionMigration.findMany).toHaveBeenCalledWith({
        where: { id: { startsWith: 'sm_' } },
        select: { id: true },
      });
      expect(idGen.seed).toHaveBeenCalledWith('sm', 5);
      expect(prisma.sessionMigration.create).toHaveBeenCalledTimes(2);
      const createdIds = prisma.sessionMigration.create.mock.calls.map(
        (c) => c[0].data.id,
      );
      expect(createdIds).toEqual(['sm_0000000001', 'sm_0000000006']);
      const updatedIds = prisma.sessionMigration.update.mock.calls.map(
        (c) => c[0].where.id,
      );
      expect(updatedIds).not.toContain('sm_0000000001');
      expect(updatedIds.every((id) => id === 'sm_0000000006')).toBe(true);
    });

    it('create 连续 P2002 两次 → degraded，不 update 任何既有行', async () => {
      prisma.sessionMigration.findMany.mockResolvedValue([
        { id: 'sm_0000000005' },
      ]);
      prisma.sessionMigration.create.mockRejectedValue({ code: 'P2002' });

      const res = await service.migrateIfNeeded(params());

      expect(res).toMatchObject({ migrated: false, reason: 'degraded' });
      expect(res.migrationId).toBeUndefined();
      expect(prisma.sessionMigration.create).toHaveBeenCalledTimes(2);
      expect(prisma.sessionMigration.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.sessionMigration.update).not.toHaveBeenCalled();
      expect(prisma.sessionMigration.updateMany).not.toHaveBeenCalled();
      expect(workerClient.exportSession).not.toHaveBeenCalled();
    });

    it('create 非 P2002 失败 → degraded，不重试也不 update 既有行', async () => {
      prisma.sessionMigration.create.mockRejectedValue({ code: 'P2000' });

      const res = await service.migrateIfNeeded(params());

      expect(res).toMatchObject({ migrated: false, reason: 'degraded' });
      expect(res.migrationId).toBeUndefined();
      expect(prisma.sessionMigration.create).toHaveBeenCalledTimes(1);
      expect(prisma.sessionMigration.findMany).not.toHaveBeenCalled();
      expect(prisma.sessionMigration.update).not.toHaveBeenCalled();
      expect(prisma.sessionMigration.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('metrics (T10)', () => {
    const family = (name: string) =>
      runtimeMetrics.toFamilies().find((f) => f.name === name) as
        | {
            samples?: Array<{
              labels: Record<string, string>;
              value: number;
            }>;
            histograms?: Array<{
              labels: Record<string, string>;
              sum: number;
              count: number;
            }>;
          }
        | undefined;

    beforeEach(() => {
      runtimeMetrics.reset();
    });

    afterAll(() => {
      runtimeMetrics.reset();
    });

    it('flag 未开启 → total{result=skipped,trigger=preference}=1 + duration 记录', async () => {
      delete process.env.SESSION_MIGRATION_ENABLED;
      await service.migrateIfNeeded(params());

      const total = family('session_migration_total');
      expect(total?.samples).toEqual([
        {
          labels: { result: 'skipped', trigger: 'preference' },
          value: 1,
        },
      ]);
      const duration = family('session_migration_duration_seconds');
      expect(duration?.histograms).toEqual([
        expect.objectContaining({
          labels: { result: 'skipped', trigger: 'preference' },
          count: 1,
        }),
      ]);
      expect(family('session_migration_transcript_bytes')).toBeUndefined();
    });

    it('happy path → result=migrated 且 transcript_bytes 记录 123', async () => {
      await service.migrateIfNeeded(params({ trigger: 'manual' }));

      const total = family('session_migration_total');
      expect(total?.samples).toEqual([
        {
          labels: { result: 'migrated', trigger: 'manual' },
          value: 1,
        },
      ]);
      const bytes = family('session_migration_transcript_bytes');
      expect(bytes?.histograms).toEqual([
        expect.objectContaining({
          labels: { result: 'migrated', trigger: 'manual' },
          sum: 123,
          count: 1,
        }),
      ]);
    });

    it('export 源不可达 → result=degraded', async () => {
      workerClient.exportSession.mockRejectedValue(
        new WorkerUnavailableException('w_old', 'socket hang up'),
      );
      await service.migrateIfNeeded(params());

      expect(family('session_migration_total')?.samples).toEqual([
        {
          labels: { result: 'degraded', trigger: 'preference' },
          value: 1,
        },
      ]);
    });

    it('import 失败 → result=failed 且 duration 记录', async () => {
      workerClient.importSession.mockRejectedValue(
        new WorkerUnavailableException('w_new', 'import HTTP 500', 500),
      );
      await service.migrateIfNeeded(params());

      expect(family('session_migration_total')?.samples).toEqual([
        {
          labels: { result: 'failed', trigger: 'preference' },
          value: 1,
        },
      ]);
      const duration = family('session_migration_duration_seconds');
      expect(duration?.histograms).toEqual([
        expect.objectContaining({
          labels: { result: 'failed', trigger: 'preference' },
          count: 1,
        }),
      ]);
    });
  });

  describe('执行节点变更一次性提示（getPendingNotice / markNoticeDelivered）', () => {
    it('返回最新已 bound 且未通知的迁移记录', async () => {
      prisma.sessionMigration.findFirst.mockResolvedValue({
        id: 'sm_1',
        oldWorkerId: 'w_old',
        newWorkerId: 'w_new',
      });

      const res = await service.getPendingNotice('s_1');

      expect(prisma.sessionMigration.findFirst).toHaveBeenCalledWith({
        where: { sessionId: 's_1', status: 'bound', notifiedAt: null },
        orderBy: { finishedAt: 'desc' },
        select: { id: true, oldWorkerId: true, newWorkerId: true },
      });
      expect(res).toEqual({
        migrationId: 'sm_1',
        oldWorkerId: 'w_old',
        newWorkerId: 'w_new',
      });
    });

    it('无记录 → null；查询异常 fail-open 返回 null', async () => {
      prisma.sessionMigration.findFirst.mockResolvedValue(null);
      await expect(service.getPendingNotice('s_1')).resolves.toBeNull();

      prisma.sessionMigration.findFirst.mockRejectedValue(new Error('db down'));
      await expect(service.getPendingNotice('s_1')).resolves.toBeNull();
    });

    it('markNoticeDelivered 只更新 notifiedAt=null 的行，异常吞掉不抛', async () => {
      await service.markNoticeDelivered('sm_1');
      expect(prisma.sessionMigration.updateMany).toHaveBeenCalledWith({
        where: { id: 'sm_1', notifiedAt: null },
        data: { notifiedAt: expect.any(Date) },
      });

      prisma.sessionMigration.updateMany.mockRejectedValue(
        new Error('db down'),
      );
      await expect(
        service.markNoticeDelivered('sm_1'),
      ).resolves.toBeUndefined();
    });
  });
});
