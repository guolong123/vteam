import { Test, TestingModule } from '@nestjs/testing';
import { HealthCheckService, PrismaHealthIndicator } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  let controller: HealthController;
  let health: { check: jest.Mock };
  let db: { pingCheck: jest.Mock };
  const prismaMock = { $queryRaw: jest.fn() };

  beforeEach(async () => {
    health = { check: jest.fn() };
    db = { pingCheck: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: HealthCheckService, useValue: health },
        { provide: PrismaHealthIndicator, useValue: db },
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();

    controller = module.get(HealthController);
  });

  it('live returns health check with no indicators', async () => {
    health.check.mockResolvedValue({ status: 'ok' });

    const res = await controller.live();

    expect(health.check).toHaveBeenCalledWith([]);
    expect(res).toEqual({ status: 'ok' });
  });

  it('check (legacy alias) returns liveness with no indicators', async () => {
    health.check.mockResolvedValue({ status: 'ok' });

    const res = await controller.check();

    expect(health.check).toHaveBeenCalledWith([]);
    expect(res).toEqual({ status: 'ok' });
  });

  it('ready checks database via PrismaHealthIndicator', async () => {
    db.pingCheck.mockResolvedValue({ database: { status: 'up' } });
    health.check.mockImplementation(
      async (indicators: Array<() => unknown>) => ({
        status: 'ok',
        details: await Promise.all(indicators.map((fn) => fn())),
      }),
    );

    const res = await controller.ready();

    expect(health.check).toHaveBeenCalledTimes(1);
    const [indicators] = health.check.mock.calls[0] as [Array<() => unknown>];
    expect(indicators).toHaveLength(1);
    expect(db.pingCheck).toHaveBeenCalledWith('database', prismaMock);
    expect(res).toEqual({
      status: 'ok',
      details: [{ database: { status: 'up' } }],
    });
  });
});
