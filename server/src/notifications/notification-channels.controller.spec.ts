import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NotificationChannelsController } from './notification-channels.controller';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { NotificationRegistryService } from './notification-registry.service';
import { NotificationDeliveryService } from './notification-delivery.service';
import { NotificationDispatcherService } from './notification-dispatcher.service';

describe('NotificationChannelsController', () => {
  let controller: NotificationChannelsController;
  const adminUser = {
    id: 'u_admin',
    username: 'admin',
    roleId: 'r_admin',
  } as any;
  const normalUser = { id: 'u_1', username: 'u1', roleId: 'r_member' } as any;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [NotificationChannelsController],
      providers: [
        {
          provide: PrismaService,
          useValue: {
            notificationChannel: {
              findMany: jest.fn(),
              findUnique: jest.fn(),
              create: jest.fn(),
              update: jest.fn(),
              delete: jest.fn(),
            },
            notificationDelivery: { findMany: jest.fn() },
            taskNotificationChannel: { findMany: jest.fn() },
            task: { findUnique: jest.fn() },
            user: {
              findUnique: jest.fn(),
              findMany: jest.fn().mockResolvedValue([]),
            },
          },
        },
        IdGeneratorService,
        {
          provide: NotificationRegistryService,
          useValue: { get: jest.fn(), startEnabled: jest.fn() },
        },
        {
          provide: NotificationDeliveryService,
          useValue: { listByChannel: jest.fn() },
        },
        {
          provide: NotificationDispatcherService,
          useValue: { dispatchToChannel: jest.fn() },
        },
      ],
    }).compile();
    controller = module.get(NotificationChannelsController);
    (controller as any).prisma.user.findUnique.mockResolvedValue({
      id: 'u_admin',
      enabled: true,
      role: { permissions: { users: { manage: true } } },
    });
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('normal user create becomes personal channel', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockResolvedValue({
      id: 'u_1',
      enabled: true,
      role: { permissions: {} },
    });
    prisma.notificationChannel.create.mockImplementation(
      async ({ data }: any) => ({
        ...data,
        lastStatus: null,
        lastError: null,
      }),
    );

    const row = await (controller as any).create(
      {
        name: 'mine',
        type: 'webhook',
        config: {
          targetUrl: 'https://example.com/hook',
          events: ['task.status_changed'],
        },
        secrets: {},
      },
      normalUser,
    );

    expect(prisma.notificationChannel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerType: 'user',
          ownerUserId: 'u_1',
        }),
      }),
    );
    expect(row.ownerType).toBe('user');
    expect(row.ownerUserId).toBe('u_1');
  });

  it('normal user list includes platform channels + own channels, excludes other users channels', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockResolvedValue({
      id: 'u_1',
      enabled: true,
      role: { permissions: {} },
    });
    prisma.notificationChannel.findMany.mockResolvedValue([
      {
        id: 'nc_platform',
        name: 'platform',
        ownerType: 'platform',
        ownerUserId: null,
        secrets: {},
      },
      {
        id: 'nc_mine',
        name: 'mine',
        ownerType: 'user',
        ownerUserId: 'u_1',
        secrets: {},
      },
    ]);

    const rows = await (controller as any).list(normalUser);
    expect(prisma.notificationChannel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { ownerType: 'platform' },
            { ownerType: 'user', ownerUserId: 'u_1' },
          ],
        },
      }),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.id)).toEqual(['nc_platform', 'nc_mine']);
  });

  it('normal user cannot update or delete others channel', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockResolvedValue({
      id: 'u_1',
      enabled: true,
      role: { permissions: {} },
    });
    prisma.notificationChannel.findUnique.mockResolvedValue({
      id: 'nc_other',
      name: 'other',
      type: 'webhook',
      config: {
        targetUrl: 'https://example.com/hook',
        events: ['task.status_changed'],
      },
      secrets: {},
      enabled: true,
      ownerType: 'user',
      ownerUserId: 'u_2',
    });

    await expect(
      (controller as any).update('nc_other', { name: 'x' }, normalUser),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      (controller as any).remove('nc_other', normalUser),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.notificationChannel.update).not.toHaveBeenCalled();
    expect(prisma.notificationChannel.delete).not.toHaveBeenCalled();
  });

  it('normal user can read platform channel detail but cannot update/delete it', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockResolvedValue({
      id: 'u_1',
      enabled: true,
      role: { permissions: {} },
    });
    const platformChannel = {
      id: 'nc_platform',
      name: 'platform',
      type: 'webhook',
      config: {
        targetUrl: 'https://example.com/hook',
        events: ['task.status_changed'],
      },
      secrets: { token: 'secret' },
      enabled: true,
      ownerType: 'platform',
      ownerUserId: null,
    };
    prisma.notificationChannel.findUnique.mockResolvedValue(platformChannel);

    const detail = await (controller as any).findOne('nc_platform', normalUser);
    expect(detail.id).toBe('nc_platform');
    expect(detail.ownerType).toBe('platform');

    await expect(
      (controller as any).update('nc_platform', { name: 'x' }, normalUser),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      (controller as any).remove('nc_platform', normalUser),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.notificationChannel.update).not.toHaveBeenCalled();
    expect(prisma.notificationChannel.delete).not.toHaveBeenCalled();
  });

  it('admin can list all and change owner', async () => {
    const prisma = (controller as any).prisma;
    prisma.notificationChannel.findMany.mockResolvedValue([]);
    await (controller as any).list(adminUser);
    expect(prisma.notificationChannel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: undefined }),
    );

    prisma.notificationChannel.findUnique.mockResolvedValue({
      id: 'nc_1',
      name: 'mine',
      type: 'webhook',
      config: {
        targetUrl: 'https://example.com/hook',
        events: ['task.status_changed'],
      },
      secrets: {},
      enabled: true,
      ownerType: 'user',
      ownerUserId: 'u_1',
    });
    prisma.notificationChannel.update.mockImplementation(
      async ({ data }: any) => ({
        id: 'nc_1',
        name: 'mine',
        type: 'webhook',
        config: {
          targetUrl: 'https://example.com/hook',
          events: ['task.status_changed'],
        },
        secrets: {},
        enabled: true,
        ...data,
      }),
    );

    const updated = await (controller as any).update(
      'nc_1',
      { ownerType: 'platform', ownerUserId: null },
      adminUser,
    );
    expect(prisma.notificationChannel.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerType: 'platform',
          ownerUserId: null,
        }),
      }),
    );
    expect(updated.ownerType).toBe('platform');
  });

  it('admin changing owner to non-existent user gets BadRequestException', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === 'u_admin') {
        return {
          id: 'u_admin',
          enabled: true,
          role: { permissions: { users: { manage: true } } },
        };
      }
      return null;
    });
    prisma.notificationChannel.findUnique.mockResolvedValue({
      id: 'nc_1',
      name: 'mine',
      type: 'webhook',
      config: {
        targetUrl: 'https://example.com/hook',
        events: ['task.status_changed'],
      },
      secrets: {},
      enabled: true,
      ownerType: 'platform',
      ownerUserId: null,
    });

    const err = await (controller as any)
      .update(
        'nc_1',
        { ownerType: 'user', ownerUserId: 'u_missing' },
        adminUser,
      )
      .catch((e: any) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: 'OWNER_USER_NOT_FOUND',
      message: 'owner user not found',
    });
    expect(prisma.notificationChannel.update).not.toHaveBeenCalled();
  });

  it('list/findOne enrich user-owned channel with ownerDisplayName (no raw id fallback)', async () => {
    const prisma = (controller as any).prisma;
    prisma.user.findUnique.mockResolvedValue({
      id: 'u_admin',
      enabled: true,
      role: { permissions: { users: { manage: true } } },
    });
    prisma.user.findMany.mockResolvedValue([
      { id: 'u_1', displayName: 'Alice', username: 'alice' },
    ]);
    prisma.notificationChannel.findMany.mockResolvedValue([
      {
        id: 'ch_1',
        name: 'mine',
        type: 'webhook',
        config: {},
        secrets: {},
        enabled: true,
        ownerType: 'user',
        ownerUserId: 'u_1',
      },
      {
        id: 'ch_2',
        name: 'platform',
        type: 'webhook',
        config: {},
        secrets: {},
        enabled: true,
        ownerType: 'platform',
        ownerUserId: null,
      },
    ]);
    const rows = await (controller as any).list(adminUser);
    expect(rows[0].ownerDisplayName).toBe('Alice');
    expect(rows[0].ownerUserId).toBe('u_1');
    expect(rows[1].ownerDisplayName).toBeNull();

    prisma.notificationChannel.findUnique.mockResolvedValue({
      id: 'ch_1',
      name: 'mine',
      type: 'webhook',
      config: {},
      secrets: {},
      enabled: true,
      ownerType: 'user',
      ownerUserId: 'u_1',
    });
    const one = await (controller as any).findOne('ch_1', adminUser);
    expect(one.ownerDisplayName).toBe('Alice');
  });
});
