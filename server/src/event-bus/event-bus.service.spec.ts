import { Test, TestingModule } from '@nestjs/testing';
import { EventBusService } from './event-bus.service';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { NotificationRegistryService } from '../notifications/notification-registry.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import {
  EVENT_DELIVERY_STATUS,
  PLATFORM_EVENT_STATUS,
} from './event-bus.constants';

describe('EventBusService', () => {
  let service: EventBusService;
  let prisma: any;
  let idGen: any;
  let auditLogs: any;
  let registry: any;
  let delivery: any;

  beforeEach(async () => {
    prisma = {
      platformEvent: {
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      eventDelivery: {
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    idGen = { nextId: jest.fn() };
    auditLogs = { recordBestEffort: jest.fn().mockResolvedValue(undefined) };
    registry = { get: jest.fn() };
    delivery = { log: jest.fn().mockResolvedValue({ id: 'nd_1' }) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventBusService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
        { provide: AuditLogsService, useValue: auditLogs },
        { provide: NotificationRegistryService, useValue: registry },
        { provide: NotificationDeliveryService, useValue: delivery },
      ],
    }).compile();

    service = module.get(EventBusService);
  });

  it('publish creates a platform event', async () => {
    idGen.nextId.mockResolvedValue('pev_0000000001');
    prisma.platformEvent.create.mockImplementation(async ({ data }: any) => ({
      ...data,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }));

    const row = await service.publish({
      type: 'task.status_changed',
      source: 'test',
      taskId: 't_1',
      teamId: 'tm_1',
      payload: { taskId: 't_1', from: 'pending', to: 'in_progress' },
    });

    expect(idGen.nextId).toHaveBeenCalledWith('pev');
    expect(prisma.platformEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: 'pev_0000000001',
          type: 'task.status_changed',
          source: 'test',
          taskId: 't_1',
          teamId: 'tm_1',
          status: PLATFORM_EVENT_STATUS.recorded,
        }),
      }),
    );
    expect(row.id).toBe('pev_0000000001');
  });

  it('publish returns null in bestEffort mode on error', async () => {
    idGen.nextId.mockRejectedValue(new Error('boom'));
    const row = await service.publish({
      type: 'agent.reply',
      source: 'test',
      payload: {},
      bestEffort: true,
    });
    expect(row).toBeNull();
  });

  it('listEvents returns paginated events', async () => {
    prisma.platformEvent.findMany.mockResolvedValue([{ id: 'pev_1' }]);
    prisma.platformEvent.count.mockResolvedValue(1);

    const res = await service.listEvents({
      page: 1,
      pageSize: 20,
      type: 'agent.reply',
    });

    expect(prisma.platformEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: 'agent.reply' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(res).toEqual({
      items: [{ id: 'pev_1' }],
      total: 1,
      page: 1,
      pageSize: 20,
    });
  });

  it('listDeliveries returns paginated deliveries', async () => {
    prisma.eventDelivery.findMany.mockResolvedValue([{ id: 'evd_1' }]);
    prisma.eventDelivery.count.mockResolvedValue(1);

    const res = await service.listDeliveries({
      status: 'failed',
      eventId: 'pev_1',
    });

    expect(prisma.eventDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'failed', eventId: 'pev_1' },
      }),
    );
    expect(res.total).toBe(1);
  });

  it('replayDelivery creates a new delivery and marks ok on success', async () => {
    prisma.eventDelivery.findUnique.mockResolvedValue({
      id: 'evd_old',
      eventId: 'pev_1',
      channelId: 'nc_1',
      attempt: 1,
      event: {
        id: 'pev_1',
        type: 'task.status_changed',
        taskId: 't_1',
        payload: { text: 'hello' },
      },
      channel: {
        id: 'nc_1',
        type: 'webhook',
        name: 'ch',
        config: {},
        secrets: {},
        enabled: true,
      },
    });
    idGen.nextId.mockResolvedValue('evd_new');
    prisma.eventDelivery.create.mockImplementation(async ({ data }: any) => ({
      ...data,
    }));
    prisma.eventDelivery.update.mockImplementation(
      async ({ where, data }: any) => ({ id: where.id, ...data }),
    );
    registry.get.mockReturnValue({
      sendOutbound: jest.fn().mockResolvedValue({ statusCode: 200 }),
    });

    const res = await service.replayDelivery('evd_old', 'u_admin');

    expect(prisma.eventDelivery.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: 'evd_new',
          eventId: 'pev_1',
          channelId: 'nc_1',
          attempt: 2,
          status: EVENT_DELIVERY_STATUS.pending,
          replayedFromId: 'evd_old',
        }),
      }),
    );
    expect(prisma.eventDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evd_new' },
        data: expect.objectContaining({ status: EVENT_DELIVERY_STATUS.ok }),
      }),
    );
    expect(auditLogs.recordBestEffort).toHaveBeenCalled();
    expect(res.status).toBe(EVENT_DELIVERY_STATUS.ok);
  });

  it('replayDelivery marks failed when adapter throws', async () => {
    prisma.eventDelivery.findUnique.mockResolvedValue({
      id: 'evd_old',
      eventId: 'pev_1',
      channelId: 'nc_1',
      attempt: 0,
      event: { id: 'pev_1', type: 'agent.reply', taskId: null, payload: {} },
      channel: {
        id: 'nc_1',
        type: 'webhook',
        name: 'ch',
        config: {},
        secrets: {},
        enabled: true,
      },
    });
    idGen.nextId.mockResolvedValue('evd_new');
    prisma.eventDelivery.create.mockImplementation(async ({ data }: any) => ({
      ...data,
    }));
    prisma.eventDelivery.update.mockImplementation(
      async ({ where, data }: any) => ({ id: where.id, ...data }),
    );
    registry.get.mockReturnValue({
      sendOutbound: jest.fn().mockRejectedValue(new Error('boom')),
    });

    const res = await service.replayDelivery('evd_old', 'u_admin');

    expect(res.status).toBe(EVENT_DELIVERY_STATUS.failed);
    expect(res.lastError).toContain('boom');
  });
});
