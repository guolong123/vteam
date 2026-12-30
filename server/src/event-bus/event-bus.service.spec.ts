import { Test, TestingModule } from '@nestjs/testing';
import { EventBusService } from './event-bus.service';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { NotificationRegistryService } from '../notifications/notification-registry.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import {
  EVENT_DELIVERY_MAX_ATTEMPTS,
  EVENT_DELIVERY_RETRY_BACKOFF_MS,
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
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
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
          nextRetryAt: null,
          replayedFromId: 'evd_old',
        }),
      }),
    );
    expect(prisma.eventDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'evd_new' }),
      }),
    );
    expect(prisma.eventDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evd_new' },
        data: expect.objectContaining({
          status: EVENT_DELIVERY_STATUS.ok,
          nextRetryAt: null,
          lastError: null,
        }),
      }),
    );
    expect(delivery.log).toHaveBeenCalled();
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

    // manual replay uses shared dispatch: first failure schedules retry (attempt 1 < max)
    expect(res.status).toBe(EVENT_DELIVERY_STATUS.retrying);
    expect(res.lastError).toContain('boom');
    expect(res.nextRetryAt).toBeInstanceOf(Date);
  });

  it('runDeliveryWorkerOnce sends due pending delivery and marks ok', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    prisma.eventDelivery.findMany.mockResolvedValue([
      {
        id: 'evd_1',
        eventId: 'pev_1',
        channelId: 'nc_1',
        attempt: 0,
        status: EVENT_DELIVERY_STATUS.pending,
        nextRetryAt: null,
        event: {
          id: 'pev_1',
          type: 'agent.reply',
          taskId: 't_1',
          payload: { text: 'hi' },
        },
        channel: {
          id: 'nc_1',
          type: 'webhook',
          config: { url: 'https://example.test' },
          secrets: {},
          enabled: true,
        },
      },
    ]);
    prisma.eventDelivery.update.mockImplementation(
      async ({ where, data }: any) => ({ id: where.id, ...data }),
    );
    registry.get.mockReturnValue({
      sendOutbound: jest.fn().mockResolvedValue({ statusCode: 204 }),
    });

    const res = await service.runDeliveryWorkerOnce(now);

    expect(prisma.eventDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: {
            in: [EVENT_DELIVERY_STATUS.pending, EVENT_DELIVERY_STATUS.retrying],
          },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        }),
      }),
    );
    expect(prisma.eventDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evd_1' },
        data: expect.objectContaining({
          attempt: 1,
          status: EVENT_DELIVERY_STATUS.ok,
          responseCode: 204,
          lastError: null,
          nextRetryAt: null,
        }),
      }),
    );
    expect(res).toEqual(
      expect.objectContaining({
        skipped: false,
        processed: 1,
        ok: 1,
        failed: 0,
        dead: 0,
      }),
    );
  });

  it('runDeliveryWorkerOnce schedules retry with backoff on failure', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    prisma.eventDelivery.findMany.mockResolvedValue([
      {
        id: 'evd_2',
        eventId: 'pev_2',
        channelId: 'nc_1',
        attempt: 0,
        status: EVENT_DELIVERY_STATUS.pending,
        nextRetryAt: null,
        event: { id: 'pev_2', type: 'agent.reply', taskId: 't_1', payload: {} },
        channel: {
          id: 'nc_1',
          type: 'webhook',
          config: {},
          secrets: {},
          enabled: true,
        },
      },
    ]);
    prisma.eventDelivery.update.mockImplementation(
      async ({ where, data }: any) => ({ id: where.id, ...data }),
    );
    registry.get.mockReturnValue({
      sendOutbound: jest.fn().mockRejectedValue(new Error('network down')),
    });

    const res = await service.runDeliveryWorkerOnce(now);

    expect(prisma.eventDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evd_2' },
        data: expect.objectContaining({
          attempt: 1,
          status: EVENT_DELIVERY_STATUS.retrying,
          lastError: 'network down',
          nextRetryAt: new Date(
            now.getTime() + EVENT_DELIVERY_RETRY_BACKOFF_MS[0],
          ),
        }),
      }),
    );
    expect(res.failed).toBe(1);
    expect(res.dead).toBe(0);
  });

  it('runDeliveryWorkerOnce marks dead when max attempts reached', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    prisma.eventDelivery.findMany.mockResolvedValue([
      {
        id: 'evd_dead',
        eventId: 'pev_3',
        channelId: 'nc_1',
        attempt: EVENT_DELIVERY_MAX_ATTEMPTS - 1,
        status: EVENT_DELIVERY_STATUS.retrying,
        nextRetryAt: now,
        event: { id: 'pev_3', type: 'agent.reply', taskId: 't_1', payload: {} },
        channel: {
          id: 'nc_1',
          type: 'webhook',
          config: {},
          secrets: {},
          enabled: true,
        },
      },
    ]);
    prisma.eventDelivery.update.mockImplementation(
      async ({ where, data }: any) => ({ id: where.id, ...data }),
    );
    registry.get.mockReturnValue({
      sendOutbound: jest.fn().mockRejectedValue(new Error('still broken')),
    });

    const res = await service.runDeliveryWorkerOnce(now);

    expect(prisma.eventDelivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evd_dead' },
        data: expect.objectContaining({
          attempt: EVENT_DELIVERY_MAX_ATTEMPTS,
          status: EVENT_DELIVERY_STATUS.dead,
          lastError: 'still broken',
          nextRetryAt: null,
        }),
      }),
    );
    expect(res.dead).toBe(1);
  });

  it('runDeliveryWorkerOnce skips when claim is lost', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    prisma.eventDelivery.findMany.mockResolvedValue([
      {
        id: 'evd_3',
        eventId: 'pev_3',
        channelId: 'nc_1',
        attempt: 0,
        status: EVENT_DELIVERY_STATUS.pending,
        nextRetryAt: null,
        event: { id: 'pev_3', type: 'agent.reply', taskId: 't_1', payload: {} },
        channel: {
          id: 'nc_1',
          type: 'webhook',
          config: {},
          secrets: {},
          enabled: true,
        },
      },
    ]);
    prisma.eventDelivery.updateMany.mockResolvedValue({ count: 0 });
    const sendOutbound = jest.fn();
    registry.get.mockReturnValue({ sendOutbound });

    const res = await service.runDeliveryWorkerOnce(now);

    expect(sendOutbound).not.toHaveBeenCalled();
    expect(prisma.eventDelivery.update).not.toHaveBeenCalled();
    expect(res).toEqual(
      expect.objectContaining({
        skipped: false,
        processed: 1,
        ok: 0,
        failed: 0,
        dead: 0,
      }),
    );
  });
});
