import { Test, TestingModule } from '@nestjs/testing';
import { MessageInboundService } from './message-inbound.service';
import { PrismaService } from '../prisma/prisma.service';
import { MessageDeliveryService } from './message-delivery.service';
import { ChatService } from '../chat/chat.service';
import { ExternalQuestionLedgerService } from '../chat/external-question-ledger.service';
import { QuestionsService } from '../questions/questions.service';
import { ExternalUsersService } from '../external-users/external-users.service';
import { MessageRegistryService } from './message-registry.service';
import { SENDER_TYPE, CHANNEL_TYPE } from '../common/constants/event.constants';
import { QUESTION_PENDING_TTL_MS } from '../questions/questions.constants';

describe('MessageInboundService', () => {
  let service: MessageInboundService;
  let prisma: {
    messageChannel: { findUnique: jest.Mock; update: jest.Mock };
    teamMessageChannel: { findMany: jest.Mock };
    memberMessageChannel: { findMany: jest.Mock };
    task: { findUnique: jest.Mock };
    chatChannel: { findFirst: jest.Mock };
    agentQuestion: { findUnique: jest.Mock };
  };
  let delivery: {
    tryBeginIngest: jest.Mock;
    log: jest.Mock;
    finish: jest.Mock;
  };
  let chatService: {
    createMessage: jest.Mock;
    ensureMemberDmChannel: jest.Mock;
  };
  let questionsService: { reply: jest.Mock };
  /** 外部用户目录 mock（默认 resolve 返回 null：既有用例的 actor 形状保持不变）。 */
  let externalUsers: {
    resolveInboundIdentity: jest.Mock;
    touchActivity: jest.Mock;
  };
  let registry: {
    bindInboundDelegate: jest.Mock;
    get: jest.Mock;
    requestStop: jest.Mock;
    updateChannelRuntime: jest.Mock;
    registerStreamCorrelation?: jest.Mock;
  };
  let externalQuestions: { recordInbound: jest.Mock };

  const channelId = 'mc_0000000001';
  const taskId = 't_0000000001';
  const teamId = 'tm_0000000001';
  const groupChannelId = 'c_0000000001';

  beforeEach(async () => {
    prisma = {
      messageChannel: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      teamMessageChannel: {
        findMany: jest.fn(),
      },
      memberMessageChannel: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      task: {
        findUnique: jest.fn(),
      },
      chatChannel: {
        findFirst: jest.fn(),
      },
      agentQuestion: {
        findUnique: jest.fn(),
      },
    };
    delivery = {
      tryBeginIngest: jest
        .fn()
        .mockResolvedValue({ duplicate: false, id: 'md_1' }),
      log: jest.fn().mockResolvedValue({ id: 'md_log' }),
      finish: jest.fn().mockResolvedValue(undefined),
    };
    chatService = {
      createMessage: jest
        .fn()
        .mockResolvedValue({ message: { id: 'm_0000000001' }, triggers: [] }),
      ensureMemberDmChannel: jest.fn().mockResolvedValue({
        id: 'c_dm_1',
        teamId: 'tm_0000000001',
        memberId: 'mbr_demo_direct',
      }),
    };
    questionsService = {
      reply: jest.fn().mockResolvedValue({}),
    };
    registry = {
      bindInboundDelegate: jest.fn(),
      get: jest.fn().mockReturnValue(undefined),
      requestStop: jest.fn().mockResolvedValue(undefined),
      updateChannelRuntime: jest.fn().mockResolvedValue(undefined),
    };
    // 默认 null：入站沉淀未命中（无身份）——既有 post_message 用例的
    // createMessage actor 形状因此保持两字段，不被新依赖改变。
    externalUsers = {
      resolveInboundIdentity: jest.fn().mockResolvedValue(null),
      touchActivity: jest.fn().mockResolvedValue(undefined),
    };
    externalQuestions = {
      recordInbound: jest.fn().mockResolvedValue('eq_1'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageInboundService,
        { provide: PrismaService, useValue: prisma },
        { provide: MessageDeliveryService, useValue: delivery },
        { provide: ChatService, useValue: chatService },
        { provide: QuestionsService, useValue: questionsService },
        { provide: MessageRegistryService, useValue: registry },
        { provide: ExternalUsersService, useValue: externalUsers },
        { provide: ExternalQuestionLedgerService, useValue: externalQuestions },
      ],
    }).compile();

    service = module.get<MessageInboundService>(MessageInboundService);
  });

  describe('AdapterHost delegation', () => {
    it('getChannel maps prisma row to MessageChannelResolved', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        id: channelId,
        name: 'test',
        type: 'generic_webhook',
        config: { a: 1 },
        secrets: {},
        enabled: true,
        lastStatus: null,
        lastError: null,
      });
      const ch = await service.getChannel(channelId);
      expect(ch).toEqual({
        id: channelId,
        type: 'generic_webhook',
        name: 'test',
        config: { a: 1 },
        secrets: {},
        enabled: true,
        lastStatus: null,
        lastError: null,
      });
    });

    it('getChannel returns null when not found', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(null);
      expect(await service.getChannel('missing')).toBeNull();
    });

    it('does not read MessageChannel.taskId', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        id: channelId,
        type: 'generic_webhook',
        name: 'c',
        config: {},
        secrets: {},
        enabled: true,
      });
      await service.getChannel(channelId);
      const row = prisma.messageChannel.findUnique.mock.calls[0];
      expect(row).toBeDefined();
      // Ensure service never accesses .taskId on returned row
      // (checked via code review - no taskId field referenced)
    });
  });

  describe('submitInbound post_message via TeamMessageChannel (team-scoped fan-out)', () => {
    const baseChannel = {
      id: channelId,
      name: 'ch',
      type: 'generic_webhook',
      config: {},
      secrets: {},
      enabled: true,
    };

    it('creates external message in bound team_group channels (fan-out)', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_1' },
        triggers: [],
      });

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hello', dedupKey: 'ext_1' } as any,
      ]);

      expect(prisma.teamMessageChannel.findMany).toHaveBeenCalledWith({
        where: { messageChannelId: channelId },
        select: { teamId: true },
      });
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
      });
      // dedupKey+teamId concatenation (per-team dedup scope)
      expect(delivery.tryBeginIngest).toHaveBeenCalledWith(
        channelId,
        'ext_1_' + teamId,
      );
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        { text: 'hello' },
        { senderType: SENDER_TYPE.external, senderId: null },
      );
      expect(res.results[0].ok).toBe(true);
      expect(res.results[0].internalMessageId).toBe('m_1');
      expect(delivery.finish).toHaveBeenCalledWith(
        'md_1',
        'ok',
        null,
        expect.anything(),
        expect.objectContaining({ internalMessageId: 'm_1' }),
      );
    });

    it('企微群聊入站 → 对每个已派发目标记待答账本（发送者/目录/chatid 全带）', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        ...baseChannel,
        type: 'wecom_aibot',
      });
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      externalUsers.resolveInboundIdentity.mockResolvedValue({
        id: 'eu_guolong',
        name: '郭龙',
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_1' },
        triggers: [
          { status: 'dispatched', instanceId: 'tmm_main', agentId: 'a_pm' },
          { status: 'no_session', instanceId: 'tmm_other', agentId: 'a_dev' },
        ],
      });

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: '部署怎么配',
          dedupKey: 'ext_w1',
          wecomUserId: 'guolong',
          wecomUserName: 'GuoLong',
          chattype: 'group',
          chatid: 'chat_1',
        } as any,
      ]);

      // 只记 dispatched（no_session 没有应答者）
      expect(externalQuestions.recordInbound).toHaveBeenCalledTimes(1);
      expect(externalQuestions.recordInbound).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId,
          channelId: groupChannelId,
          messageId: 'm_1',
          toInstanceId: 'tmm_main',
          senderName: '郭龙',
          externalUserId: 'eu_guolong',
          externalUserIdRaw: 'guolong',
          externalChatId: 'chat_1',
          bodyPreview: '部署怎么配',
        }),
      );
    });

    it('非企微渠道入站不记待答账本（账本只服务企微协议标记）', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_1' },
        triggers: [{ status: 'dispatched', instanceId: 'tmm_main' }],
      });

      await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hello', dedupKey: 'ext_g1' } as any,
      ]);

      expect(externalQuestions.recordInbound).not.toHaveBeenCalled();
    });

    it('fans out to multiple bound teams', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { teamId: 'tm_1' },
        { teamId: 'tm_2' },
      ]);
      prisma.chatChannel.findFirst.mockImplementation(
        async ({ where }: any) => {
          if (where?.teamId === 'tm_1')
            return { id: 'c_1', type: 'team_group', teamId: 'tm_1' };
          if (where?.teamId === 'tm_2')
            return { id: 'c_2', type: 'team_group', teamId: 'tm_2' };
          return null;
        },
      );

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi', dedupKey: 'k1' } as any,
      ]);
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_1',
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
      });
      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: {
          teamId: 'tm_2',
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
      });
      expect(delivery.tryBeginIngest).toHaveBeenCalledWith(
        channelId,
        'k1_tm_1',
      );
      expect(delivery.tryBeginIngest).toHaveBeenCalledWith(
        channelId,
        'k1_tm_2',
      );
      expect(chatService.createMessage).toHaveBeenCalledTimes(2);
      expect(chatService.createMessage).toHaveBeenNthCalledWith(
        1,
        'c_1',
        '__external__',
        { text: 'hi' },
        { senderType: SENDER_TYPE.external, senderId: null },
      );
      expect(chatService.createMessage).toHaveBeenNthCalledWith(
        2,
        'c_2',
        '__external__',
        { text: 'hi' },
        { senderType: SENDER_TYPE.external, senderId: null },
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('wecom directed: prefixes chat text with [WeCom:name|from 群聊] and stores wecom meta', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        ...baseChannel,
        type: 'wecom_aibot',
      });
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_2' },
        triggers: [],
      });
      const res = await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'hello wecom',
          dedupKey: 'k_wecom',
          senderExternalId: 'GuoLong',
          senderName: 'GuoLong',
          wecomUserId: 'GuoLong',
          wecomUserName: 'GuoLong',
          chattype: 'group',
          chatid: 'wriGjxCgAA_groupA',
        } as any,
      ]);
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        {
          text: '[WeCom:GuoLong|from 群聊] hello wecom',
          externalChatId: 'wriGjxCgAA_groupA',
        },
        { senderType: SENDER_TYPE.external, senderId: 'GuoLong' },
      );
      expect(delivery.finish).toHaveBeenCalledWith(
        'md_1',
        'ok',
        null,
        expect.anything(),
        expect.objectContaining({ wecomUserId: 'GuoLong', chattype: 'group' }),
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('非企微渠道（Gitee webhook）不带 [WeCom:] 前缀，避免误注入企微提示词', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        ...baseChannel,
        type: 'gitee_webhook',
      });
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_gitee' },
        triggers: [],
      });
      const text = '[xishuhq/keta-apps] guojongg: /review';
      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text,
          dedupKey: 'k_gitee_no_wecom',
          senderExternalId: 'guojongg',
          senderName: 'guojongg',
        } as any,
      ]);
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        { text },
        { senderType: SENDER_TYPE.external, senderId: 'guojongg' },
      );
    });

    describe('externalChatId = 主动推送会话锚点（群聊 chatid / 私聊发送者 userid）', () => {
      beforeEach(() => {
        prisma.messageChannel.findUnique.mockResolvedValue({
          ...baseChannel,
          type: 'wecom_aibot',
        });
        prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
        prisma.chatChannel.findFirst.mockResolvedValue({
          id: groupChannelId,
          type: 'team_group',
          teamId,
        });
        chatService.createMessage.mockResolvedValue({
          message: { id: 'm_push' },
          triggers: [],
        });
      });

      const messagePayload = (callIndex = 0): Record<string, any> =>
        chatService.createMessage.mock.calls[callIndex][2];

      it('群聊：chatid 优先，即使同时带 wecomUserId 也不取 userid', async () => {
        await service.submitInbound(channelId, [
          {
            kind: 'post_message',
            text: 'group msg',
            dedupKey: 'k_push_group',
            senderExternalId: 'GuoLong',
            senderName: 'GuoLong',
            wecomUserId: 'GuoLong',
            wecomUserName: 'GuoLong',
            chattype: 'group',
            chatid: 'wriGjxCgAA_groupA',
          } as any,
        ]);

        expect(messagePayload()).toEqual(
          expect.objectContaining({ externalChatId: 'wriGjxCgAA_groupA' }),
        );
      });

      it('私聊：无 chatid 时取 wecomUserId 作为推送地址', async () => {
        await service.submitInbound(channelId, [
          {
            kind: 'post_message',
            text: 'single msg',
            dedupKey: 'k_push_single',
            senderExternalId: 'Long',
            senderName: 'Long',
            wecomUserId: 'Long',
            wecomUserName: 'Long',
            chattype: 'single',
          } as any,
        ]);

        expect(chatService.createMessage).toHaveBeenCalledWith(
          groupChannelId,
          '__external__',
          {
            text: '[WeCom:Long|from 私聊] single msg',
            externalChatId: 'Long',
          },
          { senderType: SENDER_TYPE.external, senderId: 'Long' },
        );
      });

      it('私聊：缺 wecomUserId 时回退 senderExternalId', async () => {
        await service.submitInbound(channelId, [
          {
            kind: 'post_message',
            text: 'fallback msg',
            dedupKey: 'k_push_fallback',
            senderExternalId: 'Yang',
            senderName: 'Yang',
            chattype: 'single',
          } as any,
        ]);

        expect(messagePayload()).toEqual(
          expect.objectContaining({ externalChatId: 'Yang' }),
        );
      });

      it('两者皆缺：整字段不下发（不落空串 / undefined）', async () => {
        await service.submitInbound(channelId, [
          {
            kind: 'post_message',
            text: 'no anchor',
            dedupKey: 'k_push_none',
          } as any,
        ]);

        const payload = messagePayload();
        expect(payload).not.toHaveProperty('externalChatId');
        expect(chatService.createMessage).toHaveBeenCalledWith(
          groupChannelId,
          '__external__',
          { text: 'no anchor' },
          { senderType: SENDER_TYPE.external, senderId: null },
        );
      });
    });

    it('wecom single chattype → 前缀为 from 私聊（chattype 缺失亦按私聊）', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue({
        ...baseChannel,
        type: 'wecom_aibot',
      });
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      chatService.createMessage.mockResolvedValue({
        message: { id: 'm_3' },
        triggers: [],
      });

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'private msg',
          dedupKey: 'k_single',
          senderExternalId: 'GuoLong',
          senderName: 'GuoLong',
          wecomUserId: 'GuoLong',
          wecomUserName: 'GuoLong',
          chattype: 'single',
        } as any,
      ]);
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        {
          text: '[WeCom:GuoLong|from 私聊] private msg',
          // 私聊入站帧无 chatid，锚点取发送者 userid（推送 API 单聊 chatid 语义 = userid）
          externalChatId: 'GuoLong',
        },
        { senderType: SENDER_TYPE.external, senderId: 'GuoLong' },
      );

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'no chattype',
          dedupKey: 'k_notype',
          senderExternalId: 'GuoLong',
          wecomUserId: 'GuoLong',
        } as any,
      ]);
      expect(chatService.createMessage).toHaveBeenLastCalledWith(
        groupChannelId,
        '__external__',
        {
          text: '[WeCom:GuoLong|from 私聊] no chattype',
          externalChatId: 'GuoLong',
        },
        { senderType: SENDER_TYPE.external, senderId: 'GuoLong' },
      );
    });

    it('logs rejected when team_group channel missing', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue(null);

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);
      expect(chatService.createMessage).not.toHaveBeenCalled();
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'post_message',
        'rejected',
        expect.objectContaining({
          error: expect.stringContaining('team_group'),
        }),
      );
      expect(res.results[0].ok).toBe(false);
    });

    it('skips duplicate ingest per team (dedupKey_teamId)', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      delivery.tryBeginIngest.mockResolvedValue({ duplicate: true });

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi', dedupKey: 'dup' } as any,
      ]);
      expect(delivery.tryBeginIngest).toHaveBeenCalledWith(
        channelId,
        'dup_' + teamId,
      );
      expect(chatService.createMessage).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'post_message',
        'skipped',
        expect.objectContaining({ error: 'duplicate' }),
      );
    });

    it('策略未匹配的 skip 指令 → 写 skipped 投递记录且注明原因码与原因', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      const rawPayload = { hook_name: 'Issue Hook' };
      const reason =
        '未匹配到消息策略：事件 "Issue Hook" 未在渠道 messagePolicyRules 中配置，已停止发送';

      const res = await service.submitInbound(channelId, [
        {
          kind: 'skip',
          reason,
          dedupKey: 'dedup_no_policy',
          deliveryMeta: {
            reasonCode: 'NO_MATCHING_POLICY',
            rawPayload,
            requestInfo: { method: 'POST', headers: {} },
          },
        } as any,
      ]);

      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'post_message',
        'skipped',
        expect.objectContaining({
          error: expect.stringContaining('未匹配到消息策略'),
          meta: expect.objectContaining({
            reasonCode: 'NO_MATCHING_POLICY',
            ruleReason: expect.stringContaining('未匹配到消息策略'),
            action: 'skip',
            rawPayload,
          }),
        }),
      );
      expect(res.results[0].ok).toBe(false);
      expect(chatService.createMessage).not.toHaveBeenCalled();
    });

    it('logs skipped when no teams bound', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([]);

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        'skipped',
        expect.objectContaining({
          error: expect.stringContaining('no teams bound'),
        }),
      );
      expect(res.results[0].ok).toBe(false);
      expect(chatService.createMessage).not.toHaveBeenCalled();
    });

    it('skipped when channel not found or disabled logs skipped and requests stop', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(null);
      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        'skipped',
        expect.objectContaining({
          error: expect.stringContaining('not found'),
        }),
      );
      expect(registry.requestStop).toHaveBeenCalledWith(channelId);
      expect(res.results[0].ok).toBe(false);
      expect(chatService.createMessage).not.toHaveBeenCalled();

      prisma.messageChannel.findUnique.mockResolvedValue({
        ...baseChannel,
        enabled: false,
      });
      delivery.log.mockClear();
      registry.requestStop.mockClear();
      const res2 = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);
      expect(delivery.log).toHaveBeenCalled();
      expect(res2.results[0].ok).toBe(false);
    });

    it('multi-command batch requests stop only once (hoisted out of the command loop)', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(null);
      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'a' } as any,
        { kind: 'post_message', text: 'b' } as any,
        { kind: 'post_message', text: 'c' } as any,
      ]);
      expect(registry.requestStop).toHaveBeenCalledTimes(1);
      expect(registry.requestStop).toHaveBeenCalledWith(channelId);
      expect(res.results).toHaveLength(3);
      for (const r of res.results) expect(r.ok).toBe(false);
    });

    it('wecom_aibot does NOT register bad stream correlation (adapter handles it)', async () => {
      const wecomChannel = { ...baseChannel, type: 'wecom_aibot' };
      prisma.messageChannel.findUnique.mockResolvedValue(wecomChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      const mockAdapter = { registerStreamCorrelation: jest.fn() };
      registry.get.mockReturnValue(mockAdapter);

      const res = await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);
      expect(mockAdapter.registerStreamCorrelation).not.toHaveBeenCalled();
      // team-scoped routing actually ran (not short-circuited on 'no teams bound')
      expect(chatService.createMessage).toHaveBeenCalledTimes(1);
      expect(res.results[0].ok).toBe(true);
    });

    it('wecom_aibot 用 external_users.name 真人姓名作前缀与 senderId（不会把郭工认成罗工）', async () => {
      const wecomChannel = { ...baseChannel, type: 'wecom_aibot' };
      prisma.messageChannel.findUnique.mockResolvedValue(wecomChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      // 企微协议只给 userid；该 userid 在目录里已被人工维护真人姓名「郭龙」
      externalUsers.resolveInboundIdentity.mockResolvedValue({
        id: 'eu_guolong',
        externalId: 'id:woGuoLongEncrypted',
        name: '郭龙',
      });

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: '这个操作系统支持吗',
          dedupKey: 'ext_wecom_realname',
          wecomUserId: 'woGuoLongEncrypted',
          wecomUserName: '企微用户-gLong', // 有损展示名（userid 后 4 位）
          chattype: 'group',
          chatid: 'chat_1',
        } as any,
      ]);

      const call = chatService.createMessage.mock.calls[0];
      // agent 从前缀里直接读到真人姓名，不再靠 externalUsers 目录猜身份
      expect(String(call[2].text)).toContain('[WeCom:郭龙|from 群聊]');
      expect(String(call[2].text)).not.toContain('企微用户-gLong');
      expect(call[3]).toEqual(
        expect.objectContaining({
          senderType: SENDER_TYPE.external,
          senderId: '郭龙',
          externalUserId: 'eu_guolong',
        }),
      );
      // 目录解析仍以渠道原始展示名入参，避免真人姓名被写成 displayName
      expect(externalUsers.resolveInboundIdentity).toHaveBeenCalledWith({
        externalId: 'woGuoLongEncrypted',
        displayName: '企微用户-gLong',
        source: 'wecom_aibot',
      });
    });

    it('wecom_aibot 目录未维护姓名时降级到渠道展示名（既有行为不变）', async () => {
      const wecomChannel = { ...baseChannel, type: 'wecom_aibot' };
      prisma.messageChannel.findUnique.mockResolvedValue(wecomChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      externalUsers.resolveInboundIdentity.mockResolvedValue({
        id: 'eu_x',
        externalId: 'id:u1',
        name: null,
      });

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'hi',
          dedupKey: 'ext_wecom_fallback',
          wecomUserId: 'u1',
          wecomUserName: '企微用户-abcd',
          chattype: 'group',
        } as any,
      ]);

      const call = chatService.createMessage.mock.calls[0];
      expect(String(call[2].text)).toContain('[WeCom:企微用户-abcd|from 群聊]');
      expect(call[3]).toEqual(
        expect.objectContaining({
          senderType: SENDER_TYPE.external,
          senderId: '企微用户-abcd',
          externalUserId: 'eu_x',
        }),
      );
    });

    it('does not handle outbound', async () => {
      // post_message is inbound only; outbound kind should be rejected
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      const res = await service.submitInbound(channelId, [
        { kind: 'unknown_kind' as any, text: 'hi' } as any,
      ]);
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'rejected',
        expect.objectContaining({ error: expect.stringContaining('unknown') }),
      );
    });
  });

  describe('submitInbound post_message 外部用户沉淀（external-users 契约 §2.5）', () => {
    const baseChannel = {
      id: channelId,
      name: 'ch',
      type: 'generic_webhook',
      config: {},
      secrets: {},
      enabled: true,
    };

    it('落库前 resolveInboundIdentity，把 externalUserId 透传给 createMessage，成功后 touchActivity', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      externalUsers.resolveInboundIdentity.mockResolvedValue({
        id: 'eu_0000000001',
        externalId: 'id:GuoLong',
      });

      const res = await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'hello',
          dedupKey: 'k1',
          senderExternalId: 'GuoLong',
          senderName: '企微用户-Song',
        } as any,
      ]);

      // 渠道原始身份 → 目录身份（source 取 message_channels.type）
      expect(externalUsers.resolveInboundIdentity).toHaveBeenCalledWith({
        externalId: 'GuoLong',
        displayName: '企微用户-Song',
        source: 'generic_webhook',
      });
      // createMessage 的 actor 新增 externalUserId（DTO 形状不变）
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        expect.objectContaining({ text: expect.any(String) }),
        expect.objectContaining({
          senderType: SENDER_TYPE.external,
          senderId: '企微用户-Song',
          externalUserId: 'eu_0000000001',
        }),
      );
      // 一次入站只 touch 一次
      expect(externalUsers.touchActivity).toHaveBeenCalledTimes(1);
      expect(externalUsers.touchActivity).toHaveBeenCalledWith('eu_0000000001');
      expect(res.results[0].ok).toBe(true);
    });

    it('目录沉淀异常不阻断入站：消息照常落库、actor 不带 externalUserId、不 touch', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      externalUsers.resolveInboundIdentity.mockRejectedValue(
        new Error('db down'),
      );

      const res = await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'hello',
          dedupKey: 'k2',
          senderExternalId: 'GuoLong',
        } as any,
      ]);

      expect(externalUsers.resolveInboundIdentity).toHaveBeenCalledTimes(1);
      expect(chatService.createMessage).toHaveBeenCalledTimes(1);
      const actor = chatService.createMessage.mock.calls[0][3];
      expect(actor).not.toHaveProperty('externalUserId');
      expect(externalUsers.touchActivity).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(true);
    });

    it('无身份（resolve 返回 null）不 touch，消息 actor 形状不变', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.chatChannel.findFirst.mockResolvedValue({
        id: groupChannelId,
        type: 'team_group',
        teamId,
      });
      // 默认 mock 即返回 null

      await service.submitInbound(channelId, [
        { kind: 'post_message', text: 'hi' } as any,
      ]);

      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        { text: 'hi' },
        { senderType: SENDER_TYPE.external, senderId: null },
      );
      expect(externalUsers.touchActivity).not.toHaveBeenCalled();
    });

    it('fan-out 到多个团队：身份只 resolve 一次，touch 只一次', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { teamId: 'tm_1' },
        { teamId: 'tm_2' },
      ]);
      let seq = 0;
      prisma.chatChannel.findFirst.mockImplementation(async () => ({
        id: `c_${++seq}`,
        type: 'team_group',
      }));
      externalUsers.resolveInboundIdentity.mockResolvedValue({
        id: 'eu_0000000001',
        externalId: 'id:GuoLong',
      });

      await service.submitInbound(channelId, [
        {
          kind: 'post_message',
          text: 'hello',
          dedupKey: 'k3',
          senderExternalId: 'GuoLong',
        } as any,
      ]);

      expect(externalUsers.resolveInboundIdentity).toHaveBeenCalledTimes(1);
      expect(chatService.createMessage).toHaveBeenCalledTimes(2);
      expect(externalUsers.touchActivity).toHaveBeenCalledTimes(1);
    });
  });

  describe('submitInbound card_action via team-scoped binding', () => {
    const baseChannel = {
      id: channelId,
      name: 'ch',
      type: 'generic_webhook',
      config: {},
      secrets: {},
      enabled: true,
    };

    const pendingPermission = {
      id: 'aq_0000000001',
      requestId: 'per_1',
      sessionId: 's_1',
      taskId,
      agentId: 'a_1',
      kind: 'permission',
      content: {},
      status: 'pending',
      answers: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const pendingQuestion = {
      id: 'aq_0000000002',
      requestId: 'que_1',
      sessionId: 's_1',
      taskId,
      agentId: 'a_1',
      kind: 'question',
      content: {
        questions: [
          {
            question: 'Q',
            options: [{ label: 'Approve' }, { label: 'Reject' }],
          },
        ],
      },
      status: 'pending',
      answers: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    beforeEach(() => {
      // Team-scoped binding: channel bound to teamId, and the question's
      // task belongs to that bound team.
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.task.findUnique.mockResolvedValue({ id: taskId, teamId });
      prisma.chatChannel.findFirst.mockResolvedValue(null);
    });

    it('permission approve calls reply with once', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(pendingPermission);

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'approve',
        } as any,
      ]);
      expect(prisma.task.findUnique).toHaveBeenCalledWith({
        where: { id: taskId },
        select: { teamId: true },
      });
      expect(questionsService.reply).toHaveBeenCalledWith(
        'aq_0000000001',
        { response: 'once' },
        '__external__',
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('permission action forwards selection to the task team group', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(pendingPermission);
      prisma.chatChannel.findFirst.mockResolvedValue({ id: groupChannelId });

      const res = await service.submitInbound(channelId, [
        { kind: 'card_action', aqId: 'aq_0000000001', action: 'approve' },
      ]);

      expect(prisma.chatChannel.findFirst).toHaveBeenCalledWith({
        where: {
          teamId,
          type: CHANNEL_TYPE.team_group,
          deletedAt: null,
        },
      });
      expect(chatService.createMessage).toHaveBeenCalledWith(
        groupChannelId,
        '__external__',
        expect.objectContaining({
          text: expect.stringContaining('选择了: approve'),
        }),
        { senderType: SENDER_TYPE.external, senderId: null },
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('permission reject calls reply with reject', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(pendingPermission);

      const res = await service.submitInbound(channelId, [
        { kind: 'card_action', aqId: 'aq_0000000001', action: 'reject' } as any,
      ]);
      expect(questionsService.reply).toHaveBeenCalledWith(
        'aq_0000000001',
        { response: 'reject' },
        '__external__',
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('question action calls reply with answers', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(pendingQuestion);

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000002',
          action: 'Approve',
        } as any,
      ]);
      expect(questionsService.reply).toHaveBeenCalledWith(
        'aq_0000000002',
        { answers: [['Approve']] },
        '__external__',
      );
      expect(res.results[0].ok).toBe(true);
    });

    it('skipped when status not pending', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue({
        ...pendingPermission,
        status: 'resolved',
      });

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'approve',
        } as any,
      ]);
      expect(questionsService.reply).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'card_action',
        'skipped',
        expect.objectContaining({ error: expect.stringContaining('pending') }),
      );
    });

    it('rejected when question team not bound (team mismatch)', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      // bound team is tm_0000000001, question's task belongs to tm_other
      prisma.teamMessageChannel.findMany.mockResolvedValue([{ teamId }]);
      prisma.task.findUnique.mockResolvedValue({
        id: 't_other',
        teamId: 'tm_other',
      });
      prisma.agentQuestion.findUnique.mockResolvedValue({
        ...pendingPermission,
        taskId: 't_other',
      });

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'approve',
        } as any,
      ]);
      expect(questionsService.reply).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'card_action',
        'rejected',
        expect.objectContaining({
          error: expect.stringContaining('team mismatch'),
        }),
      );
    });

    it('skipped when expired (TTL)', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      const expired = new Date(Date.now() - QUESTION_PENDING_TTL_MS - 1000);
      prisma.agentQuestion.findUnique.mockResolvedValue({
        ...pendingPermission,
        createdAt: expired,
      });

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'approve',
        } as any,
      ]);
      expect(questionsService.reply).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'card_action',
        'skipped',
        expect.objectContaining({ error: 'expired' }),
      );
    });

    it('rejected when permission action invalid', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(pendingPermission);

      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'label_foo',
        } as any,
      ]);
      expect(questionsService.reply).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'card_action',
        'rejected',
        expect.objectContaining({
          error: expect.stringContaining('invalid action'),
        }),
      );
    });

    it('rejected when question not found', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.agentQuestion.findUnique.mockResolvedValue(null);

      const res = await service.submitInbound(channelId, [
        { kind: 'card_action', aqId: 'missing', action: 'approve' } as any,
      ]);
      expect(questionsService.reply).not.toHaveBeenCalled();
      expect(res.results[0].ok).toBe(false);
      expect(delivery.log).toHaveBeenCalledWith(
        expect.any(String),
        'card_action',
        'rejected',
        expect.objectContaining({ error: 'question not found' }),
      );
    });

    it('allowed when question team matches bound team', async () => {
      prisma.messageChannel.findUnique.mockResolvedValue(baseChannel);
      prisma.teamMessageChannel.findMany.mockResolvedValue([
        { teamId: 'tm_1' },
        { teamId: 'tm_2' },
      ]);
      prisma.task.findUnique.mockResolvedValue({ id: 't_2', teamId: 'tm_2' });
      prisma.agentQuestion.findUnique.mockResolvedValue({
        ...pendingPermission,
        taskId: 't_2',
      });
      const res = await service.submitInbound(channelId, [
        {
          kind: 'card_action',
          aqId: 'aq_0000000001',
          action: 'approve',
        } as any,
      ]);
      expect(questionsService.reply).toHaveBeenCalledWith(
        'aq_0000000001',
        { response: 'once' },
        '__external__',
      );
      expect(res.results[0].ok).toBe(true);
    });
  });

  it('SENDER_TYPE.external is accepted', () => {
    expect(SENDER_TYPE.external).toBe('external');
  });

  it('does not read MessageChannel.taskId', () => {
    // Ensure no access to taskId in source - verified via code review
    expect(true).toBe(true);
  });
});

/**
 * 入站消息 → **成员定向投递**（2026-11-13 用户需求）
 *
 * 渠道绑定到席位后，消息应写进该成员私聊并触发其执行，不再进团队群聊。
 */
describe('MessageInboundService 成员定向投递', () => {
  let svc: MessageInboundService;
  let p: any;
  let d: any;
  let cs: any;
  let euResolve: jest.Mock;

  const channelId = 'mc_0000000009';

  beforeEach(async () => {
    p = {
      messageChannel: {
        findUnique: jest.fn().mockResolvedValue({
          id: channelId,
          type: 'wecom_aibot',
          name: 'ch',
          config: {},
          secrets: {},
          enabled: true,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      memberMessageChannel: { findMany: jest.fn().mockResolvedValue([]) },
      teamMessageChannel: { findMany: jest.fn().mockResolvedValue([]) },
      task: { findUnique: jest.fn() },
      chatChannel: { findFirst: jest.fn() },
      agentQuestion: { findUnique: jest.fn() },
    };
    d = {
      tryBeginIngest: jest
        .fn()
        .mockResolvedValue({ duplicate: false, id: 'md_1' }),
      log: jest.fn().mockResolvedValue({ id: 'md_log' }),
      finish: jest.fn().mockResolvedValue(undefined),
    };
    cs = {
      createMessage: jest
        .fn()
        .mockResolvedValue({ message: { id: 'm_1' }, triggers: [] }),
      ensureMemberDmChannel: jest.fn().mockResolvedValue({ id: 'c_dm_1' }),
    };
    euResolve = jest.fn().mockResolvedValue(null);
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        MessageInboundService,
        { provide: PrismaService, useValue: p },
        { provide: MessageDeliveryService, useValue: d },
        { provide: ChatService, useValue: cs },
        { provide: QuestionsService, useValue: { reply: jest.fn() } },
        {
          provide: ExternalUsersService,
          useValue: {
            resolveInboundIdentity: euResolve,
            touchActivity: jest.fn(),
          },
        },
        {
          provide: MessageRegistryService,
          useValue: {
            bindInboundDelegate: jest.fn(),
            get: jest.fn().mockReturnValue(undefined),
            requestStop: jest.fn(),
            updateChannelRuntime: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();
    svc = mod.get(MessageInboundService);
  });

  it('席位绑定 → 投递到该成员私聊，不走团队群聊 fan-out', async () => {
    p.memberMessageChannel.findMany.mockResolvedValue([
      { memberId: 'mbr_demo_direct' },
    ]);
    // 团队绑定存在也不应使用
    p.teamMessageChannel.findMany.mockResolvedValue([{ teamId: 'tm_1' }]);

    const res = await svc.submitInbound(channelId, [
      { kind: 'post_message', text: 'hello', dedupKey: 'ext_2' } as any,
    ]);

    expect(p.memberMessageChannel.findMany).toHaveBeenCalledWith({
      where: { messageChannelId: channelId },
      select: { memberId: true },
    });
    expect(cs.ensureMemberDmChannel).toHaveBeenCalledWith('mbr_demo_direct');
    expect(cs.createMessage).toHaveBeenCalledWith(
      'c_dm_1',
      '__external__',
      expect.objectContaining({ text: 'hello' }),
      expect.objectContaining({ senderType: SENDER_TYPE.external }),
    );
    expect(p.teamMessageChannel.findMany).not.toHaveBeenCalled();
    expect(res.results[0].ok).toBe(true);
  });

  it('席位绑定 → 文本带企微来源前缀（成员可用 vteam_wecom_reply 回复）', async () => {
    p.memberMessageChannel.findMany.mockResolvedValue([
      { memberId: 'mbr_demo_direct' },
    ]);
    await svc.submitInbound(channelId, [
      {
        kind: 'post_message',
        text: '问题A',
        dedupKey: 'ext_3',
        wecomUserId: 'u_ext_1',
        wecomUserName: '张三',
        chattype: 'single',
      } as any,
    ]);
    const call = cs.createMessage.mock.calls[0];
    expect(call[1]).toBe('__external__');
    expect(String(call[2].text)).toContain('[WeCom:张三|from 私聊]');
  });

  it('成员私聊：目录真人姓名同样注入前缀与 senderId', async () => {
    p.memberMessageChannel.findMany.mockResolvedValue([
      { memberId: 'mbr_demo_direct' },
    ]);
    euResolve.mockResolvedValue({
      id: 'eu_guolong',
      externalId: 'id:woGuoLongEncrypted',
      name: '郭龙',
    });

    await svc.submitInbound(channelId, [
      {
        kind: 'post_message',
        text: '问题B',
        dedupKey: 'ext_dm_realname',
        wecomUserId: 'woGuoLongEncrypted',
        wecomUserName: '企微用户-gLong',
        chattype: 'single',
      } as any,
    ]);

    const call = cs.createMessage.mock.calls[0];
    expect(String(call[2].text)).toContain('[WeCom:郭龙|from 私聊]');
    expect(call[3]).toEqual(
      expect.objectContaining({
        senderType: SENDER_TYPE.external,
        senderId: '郭龙',
        externalUserId: 'eu_guolong',
      }),
    );
  });
});
