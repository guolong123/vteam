import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import { runWithRequestContext } from '../common/request-context/request-context';
import { AuditLogsService } from './audit-logs.service';
import { AUDIT_LOG_ERRORS } from './audit-logs.constants';

describe('AuditLogsService', () => {
  let service: AuditLogsService;
  let prisma: {
    auditLog: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
    };
  };
  let idGen: { nextId: jest.Mock; seed: jest.Mock };

  beforeEach(async () => {
    idGen = {
      nextId: jest.fn().mockResolvedValue('aud_0000000001'),
      seed: jest.fn(),
    };
    prisma = {
      auditLog: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: data.id, ...data }),
          ),
      },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditLogsService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
      ],
    }).compile();
    service = module.get(AuditLogsService);
  });

  it('onModuleInit 对齐 aud_ 前缀续号', async () => {
    prisma.auditLog.findMany.mockResolvedValue([
      { id: 'aud_0000000042' },
      { id: 'other_0000000099' },
    ]);
    await service.onModuleInit();
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith({
      where: { id: { startsWith: 'aud_' } },
      select: { id: true },
    });
    expect(idGen.seed).toHaveBeenCalledWith('aud', 42);
  });

  it('record 合并 requestId：metadata 显式值优先，否则取请求上下文', async () => {
    await runWithRequestContext({ requestId: 'req_ctx_1' }, async () => {
      await service.record({
        action: 'auth.login.success',
        category: 'security',
        metadata: { username: 'admin' },
      });
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          requestId: 'req_ctx_1',
          username: 'admin',
        }),
      }),
    });

    prisma.auditLog.create.mockClear();
    await runWithRequestContext({ requestId: 'req_ctx_2' }, async () => {
      await service.record({
        action: 'auth.login.success',
        category: 'security',
        metadata: { requestId: 'req_explicit', username: 'admin' },
      });
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({
          requestId: 'req_explicit',
          username: 'admin',
        }),
      }),
    });
  });

  it('record 写入完整字段并默认规范值/截断超长字段', async () => {
    await service.record({
      action: 'user.role.update',
      category: 'USER_OPERATION',
      severity: 'INFO',
      actorType: 'USER',
      actorId: 'u_admin',
      target: 'role:r_dev',
      summary: '',
      metadata: { changed: ['name'] },
      workspaceId: 'ws_x',
    });

    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: 'aud_0000000001',
        workspaceId: 'ws_x',
        actorType: 'user',
        actorId: 'u_admin',
        action: 'user.role.update',
        category: 'user_operation',
        severity: 'info',
        target: 'role:r_dev',
        summary: 'user.role.update',
        metadata: { changed: ['name'] },
      }),
    });
  });

  it('record 缺 action → 400 校验错误；recordBestEffort 吞错不抛', async () => {
    await expect(service.record({ action: '' })).rejects.toMatchObject({
      response: expect.objectContaining({
        code: AUDIT_LOG_ERRORS.FIELD_INVALID,
      }),
    });
    prisma.auditLog.create.mockRejectedValueOnce(new Error('db down'));
    await expect(
      service.recordBestEffort({ action: 'worker.model.info_error' }),
    ).resolves.toBeUndefined();
  });

  it('findAll 透传筛选、时间范围与分页并返回统一分页结构', async () => {
    prisma.auditLog.findMany.mockResolvedValue([{ id: 'aud_1' }]);
    prisma.auditLog.count.mockResolvedValue(1);
    const res = await service.findAll({
      category: 'Worker_Error',
      severity: 'warning',
      actorType: 'worker',
      action: 'worker.model.info_error',
      actorId: 'w_1',
      target: 'session:s_1',
      query: 'timeout',
      from: '2026-12-17T00:00:00.000Z',
      to: '2026-12-17T23:59:59.000Z',
      page: 2,
      pageSize: 10,
    });
    expect(res).toEqual({
      items: [{ id: 'aud_1' }],
      total: 1,
      page: 2,
      pageSize: 10,
    });
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        category: 'worker_error',
        severity: 'warning',
        actorType: 'worker',
        action: 'worker.model.info_error',
        actorId: { contains: 'w_1' },
        target: { contains: 'session:s_1' },
        OR: expect.any(Array),
        createdAt: expect.objectContaining({
          gte: expect.any(Date),
          lte: expect.any(Date),
        }),
      }),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
  });

  it('findOne 不存在 → 404 AUDIT_LOG_NOT_FOUND', async () => {
    await expect(service.findOne('aud_missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
