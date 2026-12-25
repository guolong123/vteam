import { Test, TestingModule } from '@nestjs/testing';
import {
  GlobalNotifyService,
  isWithinQuietWindow,
} from './global-notify.service';
import { GlobalNotifySchedulerService } from './global-notify.scheduler';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { IdGeneratorService } from '../common/id-generator';
import { NotificationRegistryService } from '../notifications/notification-registry.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import { EVENT_TYPES } from '../common/constants/event.constants';

function makePrismaMock() {
  return {
    notification: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((args?: { data?: object }) =>
        Promise.resolve({
          id: 'ntf_0000000001',
          createdAt: new Date(),
          ...(args?.data ?? {}),
        }),
      ),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    userNotificationSetting: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    userNotificationChannel: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    teamUserMember: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    team: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    teamMember: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    agent: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    notificationChannel: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    session: {
      count: jest.fn().mockResolvedValue(0),
    },
  };
}

async function makeService(prisma: ReturnType<typeof makePrismaMock>): Promise<{
  service: GlobalNotifyService;
  realtime: { broadcast: jest.Mock };
}> {
  const realtime = { broadcast: jest.fn().mockResolvedValue({}) };
  const registry = { get: jest.fn().mockReturnValue(undefined) };
  const delivery = { log: jest.fn().mockResolvedValue({ id: 'nd_1' }) };
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      GlobalNotifyService,
      { provide: PrismaService, useValue: prisma },
      { provide: RealtimeService, useValue: realtime },
      IdGeneratorService,
      { provide: NotificationRegistryService, useValue: registry },
      { provide: NotificationDeliveryService, useValue: delivery },
    ],
  }).compile();
  return { service: module.get(GlobalNotifyService), realtime };
}

describe('isWithinQuietWindow', () => {
  it('未启用恒 false', () => {
    expect(
      isWithinQuietWindow(
        false,
        '22:00',
        '08:00',
        new Date('2026-12-25T23:00:00'),
      ),
    ).toBe(false);
  });

  it('非跨零点区间：区间内 true，区间外 false', () => {
    const win = (h: number) =>
      new Date(`2026-12-25T${String(h).padStart(2, '0')}:30:00`);
    expect(isWithinQuietWindow(true, '09:00', '17:00', win(10))).toBe(true);
    expect(isWithinQuietWindow(true, '09:00', '17:00', win(18))).toBe(false);
    // 边界：起含止不含
    expect(isWithinQuietWindow(true, '09:00', '17:00', win(9))).toBe(true);
    expect(isWithinQuietWindow(true, '09:00', '17:00', win(17))).toBe(false);
  });

  it('跨零点区间：22:00–08:00 回绕正确', () => {
    const win = (h: number) =>
      new Date(`2026-12-25T${String(h).padStart(2, '0')}:30:00`);
    expect(isWithinQuietWindow(true, '22:00', '08:00', win(23))).toBe(true);
    expect(isWithinQuietWindow(true, '22:00', '08:00', win(2))).toBe(true);
    expect(isWithinQuietWindow(true, '22:00', '08:00', win(12))).toBe(false);
    expect(isWithinQuietWindow(true, '22:00', '08:00', win(7))).toBe(true);
    expect(isWithinQuietWindow(true, '22:00', '08:00', win(8))).toBe(false);
  });

  it('非法 HH:mm 格式不生效', () => {
    expect(
      isWithinQuietWindow(
        true,
        '24:99',
        '08:00',
        new Date('2026-12-25T23:00:00'),
      ),
    ).toBe(false);
  });
});

describe('GlobalNotifyService.onMessageCreated（触发器 1：@提及）', () => {
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(() => {
    prisma = makePrismaMock();
  });

  const baseEvent = {
    messageId: 'm_0000000001',
    channelId: 'c_0000000001',
    teamId: 'tm_0000000001',
    senderType: 'user',
    senderId: 'u_alice',
    senderUserId: 'u_alice',
    bodyText: 'hello @bob',
  };

  it('@user：给被提及用户落通知并 SSE 广播', async () => {
    const { service, realtime } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      mentions: [{ type: 'user', userId: 'u_bob' }],
    });
    expect(prisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u_bob',
          type: 'mention',
          teamId: 'tm_0000000001',
          messageId: 'm_0000000001',
          dedupKey: 'm_0000000001::u_bob',
        }),
      }),
    );
    expect(realtime.broadcast).toHaveBeenCalledWith(
      EVENT_TYPES.NOTIFICATION_CREATED,
      expect.objectContaining({
        notification: expect.objectContaining({ recipientUserId: 'u_bob' }),
      }),
      { type: 'team', id: 'tm_0000000001' },
    );
  });

  it('自己 @ 自己不通知', async () => {
    const { service } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      mentions: [{ type: 'user', userId: 'u_alice' }],
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('dedupKey 已存在时幂等跳过', async () => {
    prisma.notification.findUnique.mockResolvedValue({ id: 'ntf_existing' });
    const { service } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      mentions: [{ type: 'user', userId: 'u_bob' }],
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('@all：展开为团队全部人类成员', async () => {
    prisma.teamUserMember.findMany.mockResolvedValue([
      { userId: 'u_bob' },
      { userId: 'u_carol' },
    ]);
    const { service } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      mentions: [{ type: 'all' }],
    });
    const createdUsers = prisma.notification.create.mock.calls.map(
      (c) => (c[0] as { data: { userId: string } }).data.userId,
    );
    expect(createdUsers.sort()).toEqual(['u_bob', 'u_carol']);
  });

  it('接收人设置 mentionMe=false 时不落通知', async () => {
    prisma.userNotificationSetting.findMany.mockResolvedValue([
      { userId: 'u_bob', mentionMe: false, mentionAll: true },
    ]);
    const { service } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      mentions: [{ type: 'user', userId: 'u_bob' }],
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('无团队（DM）不落 teamId，SSE 回落 global scope', async () => {
    const { service, realtime } = await makeService(prisma);
    await service.onMessageCreated({
      ...baseEvent,
      teamId: null,
      mentions: [{ type: 'user', userId: 'u_bob' }],
    });
    expect(prisma.notification.create).toHaveBeenCalled();
    expect(realtime.broadcast).toHaveBeenCalledWith(
      EVENT_TYPES.NOTIFICATION_CREATED,
      expect.anything(),
      { type: 'global' },
    );
  });

  it('异常不向上抛（fire-and-forget 契约）', async () => {
    prisma.notification.create.mockRejectedValue(new Error('db down'));
    const { service } = await makeService(prisma);
    await expect(
      service.onMessageCreated({
        ...baseEvent,
        mentions: [{ type: 'user', userId: 'u_bob' }],
      }),
    ).resolves.toBeUndefined();
  });
});

describe('GlobalNotifyService.createTeamStoppedNotifications（触发器 2）', () => {
  let prisma: ReturnType<typeof makePrismaMock>;

  beforeEach(() => {
    prisma = makePrismaMock();
  });

  const event = {
    teamId: 'tm_1',
    teamName: '测试团队',
    workspaceId: 'ws_default',
    episodeKey: '2026-12-25T00:00:00.000Z',
    userIds: ['u_bob', 'u_carol'],
  };

  it('为每个接收人落一行通知（dedupKey 含 userId，互不冲突）', async () => {
    const { service } = await makeService(prisma);
    const created = await service.createTeamStoppedNotifications(event);
    expect(created).toBe(2);
    const keys = prisma.notification.create.mock.calls.map(
      (c) => (c[0] as { data: { dedupKey: string } }).data.dedupKey,
    );
    expect(keys).toEqual([
      'group_all_stopped::tm_1::2026-12-25T00:00:00.000Z::u_bob',
      'group_all_stopped::tm_1::2026-12-25T00:00:00.000Z::u_carol',
    ]);
  });

  it('设置 groupStopped=false 的用户跳过', async () => {
    prisma.userNotificationSetting.findMany.mockResolvedValue([
      { userId: 'u_bob', groupStopped: false },
    ]);
    const { service } = await makeService(prisma);
    const created = await service.createTeamStoppedNotifications(event);
    expect(created).toBe(1);
  });

  it('无接收人返回 0', async () => {
    const { service } = await makeService(prisma);
    expect(
      await service.createTeamStoppedNotifications({ ...event, userIds: [] }),
    ).toBe(0);
  });
});

describe('GlobalNotifySchedulerService（episode 状态机）', () => {
  let prisma: ReturnType<typeof makePrismaMock>;
  let notify: { createTeamStoppedNotifications: jest.Mock };

  beforeEach(async () => {
    prisma = makePrismaMock();
    notify = {
      createTeamStoppedNotifications: jest.fn().mockResolvedValue(1),
    };
  });

  function makeScheduler() {
    return new GlobalNotifySchedulerService(
      prisma as unknown as PrismaService,
      notify as unknown as GlobalNotifyService,
    );
  }

  const teamRow = {
    id: 'tm_1',
    name: 'T',
    workspaceId: 'ws_default',
    runningSince: null as Date | null,
    idleSince: null as Date | null,
    idleNotifiedSince: null as Date | null,
  };

  it('从未观察到 running 的团队全停不触发', async () => {
    prisma.team.findMany.mockResolvedValue([teamRow]);
    prisma.session.count.mockResolvedValue(0);
    await makeScheduler().scan();
    expect(notify.createTeamStoppedNotifications).not.toHaveBeenCalled();
  });

  it('running → 全停：首次只开启 episode，宽限期内不通知', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-25T00:01:00Z'));
    try {
      prisma.team.findMany.mockResolvedValue([
        { ...teamRow, runningSince: new Date('2026-12-25T00:00:00Z') },
      ]);
      prisma.session.count.mockResolvedValue(0);
      await makeScheduler().scan();
      expect(prisma.team.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tm_1' },
          data: { idleSince: expect.any(Date) },
        }),
      );
      expect(notify.createTeamStoppedNotifications).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('全停超宽限期：通知一次并标记 idleNotifiedSince', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-25T00:05:00Z'));
    try {
      const idleStart = new Date('2026-12-25T00:00:00Z');
      prisma.team.findMany.mockResolvedValue([
        {
          ...teamRow,
          runningSince: new Date('2026-12-24T23:00:00Z'),
          idleSince: idleStart,
        },
      ]);
      prisma.session.count.mockResolvedValue(0);
      prisma.teamUserMember.findMany.mockResolvedValue([{ userId: 'u_bob' }]);
      await makeScheduler().scan();
      expect(notify.createTeamStoppedNotifications).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: 'tm_1',
          episodeKey: idleStart.toISOString(),
          userIds: ['u_bob'],
        }),
      );
      expect(prisma.team.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { idleNotifiedSince: expect.any(Date) },
        }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('已通知过的 episode 不重复通知', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-25T00:10:00Z'));
    try {
      prisma.team.findMany.mockResolvedValue([
        {
          ...teamRow,
          runningSince: new Date('2026-12-24T23:00:00Z'),
          idleSince: new Date('2026-12-25T00:00:00Z'),
          idleNotifiedSince: new Date('2026-12-25T00:03:00Z'),
        },
      ]);
      prisma.session.count.mockResolvedValue(0);
      await makeScheduler().scan();
      expect(notify.createTeamStoppedNotifications).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('恢复 running：清空 idle episode 状态', async () => {
    prisma.team.findMany.mockResolvedValue([
      {
        ...teamRow,
        runningSince: new Date('2026-12-24T23:00:00Z'),
        idleSince: new Date('2026-12-25T00:00:00Z'),
        idleNotifiedSince: new Date('2026-12-25T00:03:00Z'),
      },
    ]);
    prisma.session.count.mockResolvedValue(1);
    await makeScheduler().scan();
    expect(prisma.team.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'tm_1' },
        data: { idleSince: null, idleNotifiedSince: null },
      }),
    );
    expect(notify.createTeamStoppedNotifications).not.toHaveBeenCalled();
  });
});
