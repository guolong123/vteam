import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformConfigService } from '../platform-config/platform-config.service';
import { TaskAutoArchiveService } from './task-auto-archive.service';
import { TasksService } from './tasks.service';

describe('TaskAutoArchiveService', () => {
  let service: TaskAutoArchiveService;
  let prisma: { task: { findMany: jest.Mock } };
  let configs: { getTaskAutoArchiveConfig: jest.Mock };
  let tasks: { systemArchive: jest.Mock };

  beforeEach(async () => {
    prisma = { task: { findMany: jest.fn().mockResolvedValue([]) } };
    configs = { getTaskAutoArchiveConfig: jest.fn() };
    tasks = { systemArchive: jest.fn().mockResolvedValue({}) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TaskAutoArchiveService,
        { provide: PrismaService, useValue: prisma },
        { provide: PlatformConfigService, useValue: configs },
        { provide: TasksService, useValue: tasks },
      ],
    }).compile();
    service = module.get(TaskAutoArchiveService);
  });

  it('开关关闭 → 不查询、不归档', async () => {
    configs.getTaskAutoArchiveConfig.mockResolvedValue({
      enabled: false,
      afterDays: 7,
    });
    const result = await service.scanAndArchive(
      new Date('2026-12-18T00:00:00Z'),
    );
    expect(result).toEqual({ archived: 0, failed: 0 });
    expect(prisma.task.findMany).not.toHaveBeenCalled();
    expect(tasks.systemArchive).not.toHaveBeenCalled();
  });

  it('开关开启 → 按 completedAt 截止时间查询并逐条归档，单条失败不阻断', async () => {
    const now = new Date('2026-12-18T00:00:00Z');
    configs.getTaskAutoArchiveConfig.mockResolvedValue({
      enabled: true,
      afterDays: 7,
    });
    prisma.task.findMany.mockResolvedValue([{ id: 't_1' }, { id: 't_2' }]);
    tasks.systemArchive
      .mockResolvedValueOnce({ id: 't_1' })
      .mockRejectedValueOnce(new Error('boom'));

    const result = await service.scanAndArchive(now);

    expect(prisma.task.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'completed',
          completedAt: {
            not: null,
            lte: new Date('2026-12-11T00:00:00Z'),
          },
        },
      }),
    );
    expect(tasks.systemArchive).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ archived: 1, failed: 1 });
  });
});
