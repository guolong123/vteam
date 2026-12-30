import { DataRetentionService } from './data-retention.service';

describe('DataRetentionService', () => {
  const makeService = () => {
    const prisma = {
      auditLog: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
      notificationDelivery: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
      messageDelivery: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
      notification: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
    };
    const service = new DataRetentionService(prisma as never);
    return { service, prisma };
  };

  const originalEnv = process.env;

  beforeEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    delete process.env.DATA_RETENTION_ENABLED;
    delete process.env.DATA_RETENTION_DRY_RUN;
    delete process.env.DATA_RETENTION_INTERVAL_MS;
    delete process.env.DATA_RETENTION_BATCH_SIZE;
    delete process.env.AUDIT_LOG_RETENTION_DAYS;
    delete process.env.NOTIFICATION_DELIVERY_RETENTION_DAYS;
    delete process.env.MESSAGE_DELIVERY_RETENTION_DAYS;
    delete process.env.NOTIFICATION_READ_RETENTION_DAYS;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('deletes old rows by cutoff and loops batches', async () => {
    const { service, prisma } = makeService();
    process.env.DATA_RETENTION_BATCH_SIZE = '2';
    process.env.AUDIT_LOG_RETENTION_DAYS = '10';
    process.env.NOTIFICATION_DELIVERY_RETENTION_DAYS = '20';
    process.env.MESSAGE_DELIVERY_RETENTION_DAYS = '30';
    process.env.NOTIFICATION_READ_RETENTION_DAYS = '40';

    prisma.auditLog.findMany
      .mockResolvedValueOnce([{ id: 'aud_1' }, { id: 'aud_2' }])
      .mockResolvedValueOnce([{ id: 'aud_3' }]);
    prisma.auditLog.deleteMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 1 });

    prisma.notificationDelivery.findMany.mockResolvedValueOnce([]);
    prisma.messageDelivery.findMany.mockResolvedValueOnce([]);
    prisma.notification.findMany.mockResolvedValueOnce([]);

    const now = new Date('2026-12-30T00:00:00.000Z');
    const results = await service.runOnce(now);

    expect(prisma.auditLog.findMany).toHaveBeenNthCalledWith(1, {
      where: { createdAt: { lt: new Date('2026-12-20T00:00:00.000Z') } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    expect(prisma.auditLog.deleteMany).toHaveBeenNthCalledWith(1, {
      where: { id: { in: ['aud_1', 'aud_2'] } },
    });
    expect(prisma.auditLog.deleteMany).toHaveBeenNthCalledWith(2, {
      where: { id: { in: ['aud_3'] } },
    });

    const audit = results.find((r) => r.table === 'audit_logs');
    expect(audit).toMatchObject({
      table: 'audit_logs',
      cutoff: '2026-12-20T00:00:00.000Z',
      deleted: 3,
      batches: 2,
      dryRun: false,
    });

    // other tables still evaluated
    expect(prisma.notificationDelivery.findMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date('2026-12-10T00:00:00.000Z') } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    expect(prisma.messageDelivery.findMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date('2026-11-30T00:00:00.000Z') } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
  });

  it('dry-run does not delete and reports counts', async () => {
    const { service, prisma } = makeService();
    process.env.DATA_RETENTION_DRY_RUN = 'true';
    process.env.AUDIT_LOG_RETENTION_DAYS = '180';
    process.env.NOTIFICATION_DELIVERY_RETENTION_DAYS = '90';
    process.env.MESSAGE_DELIVERY_RETENTION_DAYS = '90';
    process.env.NOTIFICATION_READ_RETENTION_DAYS = '90';

    prisma.auditLog.count.mockResolvedValue(5);
    prisma.notificationDelivery.count.mockResolvedValue(2);
    prisma.messageDelivery.count.mockResolvedValue(0);
    prisma.notification.count.mockResolvedValue(7);

    const results = await service.runOnce(new Date('2026-12-30T00:00:00.000Z'));

    expect(prisma.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(prisma.notificationDelivery.deleteMany).not.toHaveBeenCalled();
    expect(prisma.messageDelivery.deleteMany).not.toHaveBeenCalled();
    expect(prisma.notification.deleteMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'audit_logs',
          deleted: 5,
          dryRun: true,
          batches: 1,
        }),
        expect.objectContaining({
          table: 'message_deliveries',
          deleted: 0,
          dryRun: true,
          batches: 0,
        }),
      ]),
    );
  });

  it('disabled mode does not schedule and runOnce is a no-op', async () => {
    const { service, prisma } = makeService();
    process.env.DATA_RETENTION_ENABLED = 'false';

    const intervalSpy = jest.spyOn(global, 'setInterval');
    service.onModuleInit();

    expect(intervalSpy).not.toHaveBeenCalled();
    const results = await service.runOnce(new Date('2026-12-30T00:00:00.000Z'));
    expect(results).toEqual([]);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    expect(prisma.auditLog.count).not.toHaveBeenCalled();
  });

  it('notifications query includes readAt not null', async () => {
    const { service, prisma } = makeService();
    process.env.NOTIFICATION_READ_RETENTION_DAYS = '90';

    prisma.auditLog.findMany.mockResolvedValueOnce([]);
    prisma.notificationDelivery.findMany.mockResolvedValueOnce([]);
    prisma.messageDelivery.findMany.mockResolvedValueOnce([]);
    prisma.notification.findMany.mockResolvedValueOnce([{ id: 'ntf_1' }]);
    prisma.notification.deleteMany.mockResolvedValueOnce({ count: 1 });

    await service.runOnce(new Date('2026-12-30T00:00:00.000Z'));

    const expectedCutoff = new Date('2026-10-01T00:00:00.000Z');
    expect(prisma.notification.findMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: expectedCutoff }, readAt: { not: null } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['ntf_1'] } },
    });
  });

  it('per-table error does not block other tables', async () => {
    const { service, prisma } = makeService();
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    jest
      .spyOn((service as any).logger, 'log')
      .mockImplementation(() => undefined);

    prisma.auditLog.findMany.mockRejectedValueOnce(new Error('db down'));
    prisma.notificationDelivery.findMany.mockResolvedValueOnce([
      { id: 'nd_1' },
    ]);
    prisma.notificationDelivery.deleteMany.mockResolvedValueOnce({ count: 1 });
    prisma.messageDelivery.findMany.mockResolvedValueOnce([{ id: 'md_1' }]);
    prisma.messageDelivery.deleteMany.mockResolvedValueOnce({ count: 1 });
    prisma.notification.findMany.mockResolvedValueOnce([]);

    const results = await service.runOnce(new Date('2026-12-30T00:00:00.000Z'));

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('table=audit_logs'),
    );
    expect(prisma.notificationDelivery.deleteMany).toHaveBeenCalled();
    expect(prisma.messageDelivery.deleteMany).toHaveBeenCalled();
    expect(prisma.notification.findMany).toHaveBeenCalled();

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'audit_logs',
          deleted: 0,
          skipped: 'db down',
        }),
        expect.objectContaining({
          table: 'notification_deliveries',
          deleted: 1,
        }),
        expect.objectContaining({ table: 'message_deliveries', deleted: 1 }),
        expect.objectContaining({ table: 'notifications', deleted: 0 }),
      ]),
    );
  });

  it('does not schedule when interval is <= 0', () => {
    const { service } = makeService();
    process.env.DATA_RETENTION_INTERVAL_MS = '0';
    const intervalSpy = jest.spyOn(global, 'setInterval');

    service.onModuleInit();

    expect(intervalSpy).not.toHaveBeenCalled();
  });
});
