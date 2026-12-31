import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { PrismaService } from '../prisma/prisma.service';
import { MigrateSessionDto } from './dto/migrate-session.dto';
import { SessionMigrationController } from './session-migration.controller';
import { SessionMigrationService } from './session-migration.service';

describe('SessionMigrationController', () => {
  let controller: SessionMigrationController;
  let prisma: {
    session: { findUnique: jest.Mock };
    worker: { findUnique: jest.Mock };
    sessionMigration: { findMany: jest.Mock };
  };
  let migration: { migrateIfNeeded: jest.Mock };

  const session = {
    id: 's_1',
    workerId: 'w_old',
    instanceRef: 'ses_abc',
    busyState: 'idle',
  };

  beforeEach(async () => {
    prisma = {
      session: { findUnique: jest.fn().mockResolvedValue(session) },
      worker: { findUnique: jest.fn().mockResolvedValue({ id: 'w_new' }) },
      sessionMigration: { findMany: jest.fn().mockResolvedValue([]) },
    };
    migration = {
      migrateIfNeeded: jest.fn().mockResolvedValue({
        migrated: true,
        sessionId: 's_1',
        sourceWorkerId: 'w_old',
        targetWorkerId: 'w_new',
        instanceRef: 'ses_abc',
        migrationId: 'sm_1',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SessionMigrationController],
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: SessionMigrationService, useValue: migration },
        PermissionGuard,
      ],
    }).compile();

    controller = module.get<SessionMigrationController>(
      SessionMigrationController,
    );
  });

  it('路由与鉴权元数据：非 @Public、workers.edit / workers.view 权限点', () => {
    const migrateFn = SessionMigrationController.prototype.migrateWorker;
    const listFn = SessionMigrationController.prototype.listMigrations;
    expect(Reflect.getMetadata(PATH_METADATA, migrateFn)).toBe(
      ':id/migrate-worker',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, migrateFn)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, migrateFn)).toBeUndefined();
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, listFn)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, migrateFn)).toBe(
      'workers.edit',
    );
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, listFn)).toBe(
      'workers.view',
    );
  });

  it('POST /sessions/:id/migrate-worker 成功 → 转发 manual 迁移并返回结果', async () => {
    const dto: MigrateSessionDto = { workerId: 'w_new' };
    const res = await controller.migrateWorker('s_1', dto);

    expect(prisma.session.findUnique).toHaveBeenCalledWith({
      where: { id: 's_1' },
      select: {
        id: true,
        workerId: true,
        instanceRef: true,
        busyState: true,
      },
    });
    expect(prisma.worker.findUnique).toHaveBeenCalledWith({
      where: { id: 'w_new' },
      select: { id: true },
    });
    expect(migration.migrateIfNeeded).toHaveBeenCalledWith({
      session: {
        id: 's_1',
        workerId: 'w_old',
        instanceRef: 'ses_abc',
        busyState: 'idle',
      },
      targetWorkerId: 'w_new',
      trigger: 'manual',
    });
    expect(res).toMatchObject({ migrated: true, migrationId: 'sm_1' });
  });

  it('POST 网关拒绝（migrated:false）→ 原样透传 200 结果体', async () => {
    const refusal = {
      migrated: false,
      reason: 'busy',
      sessionId: 's_1',
      sourceWorkerId: 'w_old',
      targetWorkerId: 'w_new',
    };
    migration.migrateIfNeeded.mockResolvedValue(refusal);

    const res = await controller.migrateWorker('s_1', { workerId: 'w_new' });

    expect(res).toEqual(refusal);
    expect(prisma.worker.findUnique).toHaveBeenCalled();
  });

  it('POST 未知会话 → 404 SESSION_NOT_FOUND（不调用迁移服务）', async () => {
    prisma.session.findUnique.mockResolvedValue(null);

    await expect(
      controller.migrateWorker('s_missing', { workerId: 'w_new' }),
    ).rejects.toMatchObject({
      status: 404,
      response: expect.objectContaining({ code: 'SESSION_NOT_FOUND' }),
    });
    expect(migration.migrateIfNeeded).not.toHaveBeenCalled();
  });

  it('POST 未知目标 worker → 404 WORKER_NOT_FOUND（不调用迁移服务）', async () => {
    prisma.worker.findUnique.mockResolvedValue(null);

    await expect(
      controller.migrateWorker('s_1', { workerId: 'w_missing' }),
    ).rejects.toMatchObject({
      status: 404,
      response: expect.objectContaining({ code: 'WORKER_NOT_FOUND' }),
    });
    expect(migration.migrateIfNeeded).not.toHaveBeenCalled();
  });

  it('GET /sessions/:id/migrations → 按 createdAt desc 取最近 20 条返回 { items }', async () => {
    const rows = [{ id: 'sm_2' }, { id: 'sm_1' }];
    prisma.sessionMigration.findMany.mockResolvedValue(rows);

    const res = await controller.listMigrations('s_1');

    expect(prisma.sessionMigration.findMany).toHaveBeenCalledWith({
      where: { sessionId: 's_1' },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    expect(res).toEqual({ items: rows });
  });

  it('GET 未知会话 → 404 SESSION_NOT_FOUND', async () => {
    prisma.session.findUnique.mockResolvedValue(null);

    await expect(controller.listMigrations('s_missing')).rejects.toMatchObject({
      status: 404,
      response: expect.objectContaining({ code: 'SESSION_NOT_FOUND' }),
    });
    expect(prisma.sessionMigration.findMany).not.toHaveBeenCalled();
  });
});
