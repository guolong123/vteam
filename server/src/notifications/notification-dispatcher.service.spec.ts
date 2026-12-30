import { Test, TestingModule } from '@nestjs/testing';
import {
  NotificationChannelNotBoundError,
  NotificationChannelNotFoundError,
  NotificationDispatcherService,
  formatTaskStatusMarkdown,
} from './notification-dispatcher.service';
import { RealtimeService } from '../realtime/realtime.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationRegistryService } from './notification-registry.service';
import { NotificationDeliveryService } from './notification-delivery.service';
import { EVENT_TYPES } from '../common/constants/event.constants';
import { NOTIFICATION_EVENTS } from './notification.constants';

describe('NotificationDispatcherService', () => {
  let service: NotificationDispatcherService;
  let realtime: {
    subscribe: jest.Mock;
    busListener: ((e: any) => void) | null;
    disposer: jest.Mock;
  };
  let prisma: {
    taskNotificationChannel: { findMany: jest.Mock };
    teamNotificationChannel: { findMany: jest.Mock };
    memberNotificationChannel: { findMany: jest.Mock };
    notificationChannel: { findMany: jest.Mock };
    task: { findUnique: jest.Mock };
    member: { findUnique: jest.Mock };
    chatChannel: { findUnique: jest.Mock };
  };
  let registry: { get: jest.Mock };
  let delivery: { log: jest.Mock; finish: jest.Mock };
  let adapterSendOutbound: jest.Mock;

  const makeModule = async () => {
    realtime = {
      subscribe: jest.fn((listener: (e: any) => void) => {
        realtime.busListener = listener;
        return realtime.disposer;
      }),
      busListener: null,
      disposer: jest.fn(),
    };
    prisma = {
      taskNotificationChannel: { findMany: jest.fn().mockResolvedValue([]) },
      teamNotificationChannel: { findMany: jest.fn().mockResolvedValue([]) },
      memberNotificationChannel: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      notificationChannel: { findMany: jest.fn().mockResolvedValue([]) },
      task: { findUnique: jest.fn().mockResolvedValue(null) },
      member: { findUnique: jest.fn().mockResolvedValue(null) },
      chatChannel: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    adapterSendOutbound = jest
      .fn()
      .mockResolvedValue({ externalId: 'ext_1', meta: {} });
    registry = {
      get: jest.fn().mockReturnValue({ sendOutbound: adapterSendOutbound }),
    };
    delivery = {
      log: jest.fn().mockResolvedValue({ id: 'nd_0000000001' }),
      finish: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationDispatcherService,
        { provide: RealtimeService, useValue: realtime },
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationRegistryService, useValue: registry },
        { provide: NotificationDeliveryService, useValue: delivery },
      ],
    }).compile();

    service = module.get(NotificationDispatcherService);
    return module;
  };

  const notificationChannel = (overrides: Record<string, any> = {}) => ({
    id: 'nc_1',
    name: 'ch-1',
    type: 'webhook',
    config: { events: [NOTIFICATION_EVENTS.TASK_STATUS_CHANGED] },
    secrets: {},
    enabled: true,
    ...overrides,
  });

  beforeEach(async () => {
    await makeModule();
  });

  describe('onModuleInit decoupled (auto-push disabled by default)', () => {
    it('subscribes to realtime even when autoPushEnabled is false (outbox publish), but does not auto-deliver', async () => {
      await service.onModuleInit();
      expect(realtime.subscribe).toHaveBeenCalledTimes(1);
    });

    it('subscribes when autoPushEnabled is forced true (legacy opt-in via env)', async () => {
      (service as any).autoPushEnabled = true;
      await service.onModuleInit();
      expect(realtime.subscribe).toHaveBeenCalledTimes(1);
      expect(typeof realtime.subscribe.mock.calls[0][0]).toBe('function');
      service.onModuleDestroy();
      expect(realtime.disposer).toHaveBeenCalled();
    });
  });

  describe('handle is no-op when auto-push disabled (decoupled: agent must call channel_send)', () => {
    beforeEach(async () => {
      await service.onModuleInit();
    });

    it('TASK_STATUS_CHANGED does NOT auto-dispatch even with bound enabled channel', async () => {
      const ch = notificationChannel();
      prisma.taskNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_1' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([ch]);
      prisma.task.findUnique.mockResolvedValue({ title: 'My Task' });

      const event = {
        id: 'ev_1',
        type: EVENT_TYPES.TASK_STATUS_CHANGED,
        payload: {
          taskId: 't_1',
          from: 'pending',
          to: 'in_progress',
          actorType: 'user',
          actorId: 'u_1',
        },
        scopeType: 'global' as const,
        scopeId: null,
        timestamp: new Date().toISOString(),
      };

      await service.handle(event);
      await new Promise((r) => setTimeout(r, 20));

      expect(adapterSendOutbound).not.toHaveBeenCalled();
      expect(delivery.log).not.toHaveBeenCalled();
    });

    it('AGENT_QUESTION does NOT auto-dispatch even when pending', async () => {
      const ch = notificationChannel({
        id: 'nc_q',
        type: 'wecom_group_robot',
        config: { events: [NOTIFICATION_EVENTS.AGENT_QUESTION] },
      });
      prisma.taskNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_q' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([ch]);

      const event = {
        id: 'ev_2',
        type: EVENT_TYPES.AGENT_QUESTION,
        payload: {
          question: {
            kind: 'question',
            content: {
              questions: [
                { question: 'Q1?', options: ['yes', 'no'], header: 'H' },
              ],
            },
            taskId: 't_1',
            status: 'pending',
          },
        },
        scopeType: 'global' as const,
        scopeId: null,
        timestamp: new Date().toISOString(),
      };
      await service.handle(event);
      await new Promise((r) => setTimeout(r, 20));
      expect(adapterSendOutbound).not.toHaveBeenCalled();
    });

    it('agent reply does NOT auto-dispatch even when subscribed', async () => {
      const ch = notificationChannel({
        config: { events: [NOTIFICATION_EVENTS.AGENT_REPLY] },
      });
      prisma.taskNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_1' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([ch]);
      prisma.chatChannel.findUnique.mockResolvedValue({ taskId: 't_1' });

      const event = {
        id: 'ev_3',
        type: EVENT_TYPES.CHAT_MESSAGE_NEW,
        payload: {
          message: {
            senderType: 'agent',
            status: 'sent',
            content: { text: 'hello from agent' },
            channelId: 'c_1',
          },
        },
        scopeType: 'channel' as const,
        scopeId: 'c_1',
        timestamp: new Date().toISOString(),
      };
      await service.handle(event);
      await new Promise((r) => setTimeout(r, 20));
      expect(adapterSendOutbound).not.toHaveBeenCalled();
    });
  });

  describe('manual dispatch via MCP still works (channel_send)', () => {
    beforeEach(async () => {
      await service.onModuleInit();
    });

    it('dispatchToChannel still sends via adapter and logs delivery', async () => {
      const ch = notificationChannel();
      await service.dispatchToChannel(ch, {
        kind: 'markdown',
        text: 'manual hello',
      });
      expect(adapterSendOutbound).toHaveBeenCalledTimes(1);
      expect(adapterSendOutbound.mock.calls[0][1].text).toContain(
        'manual hello',
      );
      expect(delivery.log).toHaveBeenCalledWith(
        'outbound',
        'markdown',
        'pending',
        expect.objectContaining({ channelId: 'nc_1' }),
      );
      expect(delivery.finish).toHaveBeenCalledWith(
        'nd_0000000001',
        'ok',
        null,
        expect.anything(),
        expect.anything(),
      );
    });

    it('sendToChannelByIdOrName routes to bound channel by id/name', async () => {
      const ch = notificationChannel({ id: 'nc_1', name: 'ch-1' });
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_0000000001' });
      prisma.teamNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_1' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([ch]);

      await service.sendToChannelByIdOrName('t_1', 'ch-1', 'hello via MCP');
      expect(adapterSendOutbound).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nc_1' }),
        expect.objectContaining({ kind: 'markdown', text: 'hello via MCP' }),
      );
    });

    it('sendToChannelByIdOrName throws if channel not bound to task', async () => {
      prisma.task.findUnique.mockResolvedValue({ teamId: 'tm_0000000001' });
      prisma.teamNotificationChannel.findMany.mockResolvedValue([]);
      prisma.notificationChannel.findMany.mockResolvedValue([]);
      await expect(
        service.sendToChannelByIdOrName('t_1', 'nc_missing', 'hi'),
      ).rejects.toThrow('未绑定任何通知渠道');
    });

    // 缺陷 2：两种失败条件必须可辨——「团队未绑定任何渠道」与「渠道名不存在」，
    // 且后者要带上该团队的可用渠道清单（否则调用方只能笼统报错）。
    it('未绑定任何渠道 → NotificationChannelNotBoundError（可辨）', async () => {
      prisma.teamNotificationChannel.findMany.mockResolvedValue([]);
      await expect(
        service.sendToChannelByIdOrName(null, 'nc_1', 'hi', {
          teamId: 'tm_0000000001',
        }),
      ).rejects.toBeInstanceOf(NotificationChannelNotBoundError);
    });

    it('渠道名不存在 → NotificationChannelNotFoundError 且带可用渠道清单', async () => {
      prisma.teamNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_1' },
        { notificationChannelId: 'nc_2' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([
        notificationChannel({ id: 'nc_1', name: '运维群' }),
        notificationChannel({ id: 'nc_2', name: '告警群' }),
      ]);

      const err = await service
        .sendToChannelByIdOrName(null, 'nc_missing', 'hi', {
          teamId: 'tm_0000000001',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotificationChannelNotFoundError);
      expect((err as NotificationChannelNotFoundError).available).toEqual([
        'nc_1(运维群)',
        'nc_2(告警群)',
      ]);
    });

    it('显式团队作用域（无任务）→ 仍能命中该团队绑定的渠道', async () => {
      const ch = notificationChannel({ id: 'nc_1', name: 'ch-1' });
      prisma.teamNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_1' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([ch]);

      await service.sendToChannelByIdOrName(null, 'ch-1', 'hello via MCP', {
        teamId: 'tm_0000000001',
      });
      expect(adapterSendOutbound).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nc_1' }),
        expect.objectContaining({ kind: 'markdown', text: 'hello via MCP' }),
      );
    });

    // 回归（2026-12-07 k8s 实测）：团队会话带 memberId，成员无渠道绑定时
    // 旧实现直接抛「团队 mbr_... 未绑定」，团队级渠道永远用不了。
    it('成员无任何渠道绑定 → 回退团队绑定（团队渠道不被成员路径劫持）', async () => {
      const teamCh = notificationChannel({ id: 'nc_team', name: '测试推送' });
      prisma.member.findUnique.mockResolvedValue({
        id: 'mbr_0000000008',
        status: 'active',
      });
      prisma.memberNotificationChannel.findMany.mockResolvedValue([]);
      prisma.teamNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_team' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([teamCh]);

      await service.sendToChannelByIdOrName(null, '测试推送', 'hi', {
        teamId: 'tm_0000000002',
        memberId: 'mbr_0000000008',
      });

      expect(adapterSendOutbound).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nc_team' }),
        expect.objectContaining({ kind: 'markdown', text: 'hi' }),
      );
    });

    it('成员有绑定时保持成员优先（不查团队绑定）', async () => {
      const memberCh = notificationChannel({
        id: 'nc_member',
        name: '成员渠道',
      });
      prisma.member.findUnique.mockResolvedValue({
        id: 'mbr_0000000008',
        status: 'active',
      });
      prisma.memberNotificationChannel.findMany.mockResolvedValue([
        { notificationChannelId: 'nc_member' },
      ]);
      prisma.notificationChannel.findMany.mockResolvedValue([memberCh]);

      await service.sendToChannelByIdOrName(null, '成员渠道', 'hi', {
        teamId: 'tm_0000000002',
        memberId: 'mbr_0000000008',
      });

      expect(adapterSendOutbound).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nc_member' }),
        expect.anything(),
      );
      expect(prisma.teamNotificationChannel.findMany).not.toHaveBeenCalled();
    });

    it('成员与团队均无绑定 → NotBound 报团队 id（不再把成员 id 当团队）', async () => {
      prisma.member.findUnique.mockResolvedValue({
        id: 'mbr_0000000008',
        status: 'active',
      });
      prisma.memberNotificationChannel.findMany.mockResolvedValue([]);
      prisma.teamNotificationChannel.findMany.mockResolvedValue([]);

      const err = await service
        .sendToChannelByIdOrName(null, 'nc_1', 'hi', {
          teamId: 'tm_0000000002',
          memberId: 'mbr_0000000008',
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(NotificationChannelNotBoundError);
      expect((err as NotificationChannelNotBoundError).teamId).toBe(
        'tm_0000000002',
      );
    });

    it('adapter error logged via finish failed and does not block other channels', async () => {
      const ch1 = notificationChannel({ id: 'nc_1', type: 'webhook' });
      const ch2 = notificationChannel({
        id: 'nc_2',
        type: 'wecom_group_robot',
        config: { events: [NOTIFICATION_EVENTS.TASK_STATUS_CHANGED] },
      });

      const failAdapter = {
        sendOutbound: jest.fn().mockRejectedValue(new Error('boom')),
      };
      const okAdapter = {
        sendOutbound: jest.fn().mockResolvedValue({ externalId: 'ok' }),
      };
      registry.get.mockImplementation((type: string) => {
        if (type === 'webhook') return failAdapter as any;
        return okAdapter as any;
      });
      delivery.log
        .mockResolvedValueOnce({ id: 'nd_1' })
        .mockResolvedValueOnce({ id: 'nd_2' });

      // dispatch sequentially via queue: first fails（错误必须抛给调用方，
      // 否则 channel_send 对 agent 谎报成功）, second succeeds
      await expect(
        service.dispatchToChannel(ch1, { kind: 'markdown', text: 'a' }),
      ).rejects.toThrow('boom');
      delivery.log.mockResolvedValueOnce({ id: 'nd_2' });
      await service.dispatchToChannel(ch2, { kind: 'markdown', text: 'b' });

      expect(failAdapter.sendOutbound).toHaveBeenCalled();
      expect(okAdapter.sendOutbound).toHaveBeenCalled();
      expect(delivery.finish).toHaveBeenCalledWith(
        'nd_1',
        'failed',
        'boom',
        expect.anything(),
        null,
      );
      expect(delivery.finish).toHaveBeenCalledWith(
        'nd_2',
        'ok',
        null,
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe('dispatchToChannel serial queue', () => {
    beforeEach(async () => {
      await service.onModuleInit();
    });

    it('executes per-channel sequentially (Promise chain)', async () => {
      const ch = notificationChannel({ id: 'nc_seq' });
      const order: number[] = [];
      let resolveFirst: (v: unknown) => void = () => {};
      const firstCall = new Promise((r) => (resolveFirst = r as any));
      adapterSendOutbound
        .mockImplementationOnce(async () => {
          order.push(1);
          await firstCall;
          order.push(3);
          return { externalId: 'a' };
        })
        .mockImplementationOnce(async () => {
          order.push(4);
          return { externalId: 'b' };
        });

      delivery.log.mockResolvedValue({ id: 'nd_seq' });

      const p1 = service.dispatchToChannel(ch, {
        kind: 'markdown',
        text: 'first',
      });
      const p2 = service.dispatchToChannel(ch, {
        kind: 'markdown',
        text: 'second',
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(order).toEqual([1]);

      resolveFirst(undefined);
      await Promise.all([p1, p2]);
      expect(order).toEqual([1, 3, 4]);
    });

    it('同一渠道第一条失败：错误抛给调用方，但队列不阻断后续消息', async () => {
      const ch = notificationChannel({ id: 'nc_queue_fail' });
      adapterSendOutbound
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ externalId: 'ok' });
      delivery.log.mockResolvedValue({ id: 'nd_q' });

      await expect(
        service.dispatchToChannel(ch, { kind: 'markdown', text: 'a' }),
      ).rejects.toThrow('boom');
      await expect(
        service.dispatchToChannel(ch, { kind: 'markdown', text: 'b' }),
      ).resolves.toBeUndefined();

      expect(adapterSendOutbound).toHaveBeenCalledTimes(2);
    });

    it('calls NotificationAdapter.sendOutbound with NotificationChannelResolved shape (no direction/taskId)', async () => {
      const ch = notificationChannel({ id: 'nc_shape', type: 'webhook' });
      await service.dispatchToChannel(ch, { kind: 'markdown', text: 'hi' });
      expect(adapterSendOutbound).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'nc_shape',
          type: 'webhook',
          config: expect.any(Object),
          secrets: expect.any(Object),
          enabled: true,
        }),
        expect.objectContaining({ kind: 'markdown', text: 'hi' }),
      );
      const resolved = adapterSendOutbound.mock.calls[0][0];
      expect(resolved).not.toHaveProperty('direction');
      expect(resolved).not.toHaveProperty('taskId');
    });
  });

  describe('formatTaskStatusMarkdown', () => {
    it('includes title, transition, actor', () => {
      const md = formatTaskStatusMarkdown(
        {
          taskId: 't_1',
          from: 'pending',
          to: 'in_progress',
          actorType: 'user',
          actorId: 'u_1',
        },
        'My Title',
      );
      expect(md).toContain('My Title');
      expect(md).toContain('pending');
      expect(md).toContain('in_progress');
      expect(md).toContain('user');
    });
  });
});
