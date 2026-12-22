import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ChatService } from '../chat/chat.service';
import { ExternalQuestionLedgerService } from '../chat/external-question-ledger.service';
import { QuestionsService } from '../questions/questions.service';
import { ExternalUsersService } from '../external-users/external-users.service';
import { MessageDeliveryService } from './message-delivery.service';
import { MessageRegistryService } from './message-registry.service';
import {
  MessageHost,
  MessageChannelResolved,
  InboundCommand,
} from './message-adapter';
import {
  AGENT_QUESTION_KINDS,
  AGENT_QUESTION_STATUS,
  QUESTION_PENDING_TTL_MS,
} from '../questions/questions.constants';
import { SENDER_TYPE, CHANNEL_TYPE } from '../common/constants/event.constants';
import {
  DELIVERY_DIRECTIONS,
  DELIVERY_STATUS,
  MESSAGE_CHANNEL_TYPES,
} from './message-channel.constants';

@Injectable()
export class MessageInboundService implements MessageHost {
  private readonly logger = new Logger(MessageInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: MessageDeliveryService,
    @Optional()
    private readonly chatService?: ChatService,
    @Optional()
    private readonly questionsService?: QuestionsService,
    @Optional()
    @Inject(MessageRegistryService)
    private readonly registry?: MessageRegistryService,
    /**
     * 外部渠道用户目录（external-users 契约 §2.5）：post_message 落库前把外部发送者
     * 沉淀成 external_users 实体，并把 eu_ 指针经 createMessage 的 actor 带进消息行。
     * @Optional 保证既有单测/精简装配（未导入 ExternalUsersModule）不因新依赖炸；
     * MessageChannelsModule imports ExternalUsersModule（生产装配恒有实例）。
     */
    @Optional()
    private readonly externalUsers?: ExternalUsersService,
    /**
     * 外部用户待应答账本（问题 2）：企微入站成功派发后记账，供逐条作答清单与
     * 到期催办使用。@Optional 保证既有单测/精简装配不因新依赖炸；
     * MessageChannelsModule 已 forwardRef ChatModule（生产装配恒有实例）。
     */
    @Optional()
    private readonly externalQuestions?: ExternalQuestionLedgerService,
  ) {
    if (
      this.registry &&
      typeof (this.registry as unknown as { bindInboundDelegate?: unknown })
        .bindInboundDelegate === 'function'
    ) {
      (
        this.registry as unknown as {
          bindInboundDelegate: (
            fn: (
              c: string,
              cmds: InboundCommand[],
            ) => Promise<{
              results: Array<{ ok: boolean; internalMessageId?: string }>;
            }>,
          ) => void;
        }
      ).bindInboundDelegate(this.submitInbound.bind(this));
    }
  }

  async getChannel(id: string): Promise<MessageChannelResolved | null> {
    const row = await (this.prisma as any).messageChannel.findUnique({
      where: { id },
    });
    if (!row) return null;
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      config: (row.config as Record<string, any>) ?? {},
      secrets: (row.secrets as Record<string, any>) ?? {},
      enabled: row.enabled,
      lastStatus: row.lastStatus ?? null,
      lastError: row.lastError ?? null,
    };
  }

  async updateChannelRuntime(
    id: string,
    patch: {
      lastStatus?: string;
      lastError?: string;
      configMerge?: Record<string, any>;
    },
  ): Promise<void> {
    if (
      this.registry &&
      typeof this.registry.updateChannelRuntime === 'function'
    ) {
      return this.registry.updateChannelRuntime(id, patch);
    }
    const data: Record<string, any> = {};
    if (patch.lastStatus !== undefined) data.lastStatus = patch.lastStatus;
    if (patch.lastError !== undefined) data.lastError = patch.lastError;
    if (patch.configMerge !== undefined) {
      const existing = await (this.prisma as any).messageChannel.findUnique({
        where: { id },
        select: { config: true },
      });
      const base = (existing?.config as Record<string, any>) ?? {};
      data.config = { ...base, ...patch.configMerge };
    }
    if (Object.keys(data).length === 0) return;
    await (this.prisma as any).messageChannel.update({
      where: { id },
      data,
    });
  }

  async requestStop(channelId: string): Promise<void> {
    if (this.registry && typeof this.registry.requestStop === 'function') {
      return this.registry.requestStop(channelId);
    }
    const ch = await this.getChannel(channelId);
    if (!ch) return;
  }

  registerStreamCorrelation?(
    internalMessageId: string,
    ref: { channelId: string; frameHeaders: unknown; streamId: string },
  ): void {
    this.logger.log(
      `registerStreamCorrelation internalMessageId=${internalMessageId} streamId=${ref.streamId} channelId=${ref.channelId}`,
    );
    if (
      this.registry &&
      typeof (
        this.registry as unknown as { registerStreamCorrelation?: unknown }
      ).registerStreamCorrelation === 'function'
    ) {
      try {
        (
          this.registry as unknown as {
            registerStreamCorrelation: (a: string, b: unknown) => void;
          }
        ).registerStreamCorrelation(internalMessageId, ref);
      } catch {}
    }
    const adapterFromRegistry = this.registry?.get?.(
      'wecom_aibot',
    ) as unknown as
      | { registerStreamCorrelation?: (a: string, b: unknown) => void }
      | undefined;
    if (
      adapterFromRegistry &&
      typeof adapterFromRegistry.registerStreamCorrelation === 'function'
    ) {
      try {
        adapterFromRegistry.registerStreamCorrelation(internalMessageId, ref);
      } catch {}
    }
    const adapterByChannel = this.registry?.get?.(ref.channelId) as unknown as
      | { registerStreamCorrelation?: (a: string, b: unknown) => void }
      | undefined;
    if (
      adapterByChannel &&
      adapterByChannel !== adapterFromRegistry &&
      typeof adapterByChannel.registerStreamCorrelation === 'function'
    ) {
      try {
        adapterByChannel.registerStreamCorrelation(internalMessageId, ref);
      } catch {}
    }
  }

  async submitInbound(
    channelId: string,
    commands: InboundCommand[],
  ): Promise<{ results: Array<{ ok: boolean; internalMessageId?: string }> }> {
    const results: Array<{ ok: boolean; internalMessageId?: string }> = [];
    let stopRequested = false;
    for (const cmd of commands) {
      const channelRow = await (this.prisma as any).messageChannel.findUnique({
        where: { id: channelId },
      });
      if (!channelRow || !channelRow.enabled) {
        await this.delivery.log(
          DELIVERY_DIRECTIONS.inbound,
          (cmd as any).kind ?? null,
          DELIVERY_STATUS.skipped,
          {
            channelId,
            externalId:
              (cmd as { dedupKey?: string }).dedupKey ??
              (cmd as { senderExternalId?: string }).senderExternalId ??
              null,
            error: !channelRow ? 'channel not found' : 'channel disabled',
            payload: cmd as unknown,
          },
        );
        try {
          if (!stopRequested) {
            stopRequested = true;
            await this.requestStop(channelId);
          }
        } catch {}
        results.push({ ok: false });
        continue;
      }

      // Webhook 消息策略命中 discard：在绑定/投递之前短路，写 skipped 日志
      if (cmd.kind === 'skip') {
        const skipCmd = cmd as {
          kind: 'skip';
          reason: string;
          matchedRuleId?: string;
          dedupKey?: string;
          deliveryMeta?: Record<string, any>;
        };
        const skipDedup =
          skipCmd.dedupKey ??
          (cmd as { senderExternalId?: string }).senderExternalId ??
          null;
        const reasonCode =
          (skipCmd.deliveryMeta as { reasonCode?: string } | undefined)
            ?.reasonCode ?? 'POLICY_DISCARD';
        const meta: Record<string, any> = {
          ...(skipCmd.deliveryMeta ?? {}),
          reasonCode,
          matchedRuleId: skipCmd.matchedRuleId ?? null,
          action: reasonCode === 'POLICY_DISCARD' ? 'discard' : 'skip',
          ruleReason: skipCmd.reason,
          responseInfo: {
            httpStatus: 200,
            ok: false,
            delivered: false,
            reason: skipCmd.reason,
            reasonCode,
            targets: [],
          },
        };
        await this.delivery.log(
          DELIVERY_DIRECTIONS.inbound,
          'post_message',
          DELIVERY_STATUS.skipped,
          {
            channelId,
            externalId: skipDedup,
            error: skipCmd.reason,
            payload: cmd as unknown,
            meta,
          },
        );
        results.push({ ok: false });
        continue;
      }

      /**
       * **成员定向绑定优先**（2026-11-13 用户需求）：
       * 渠道可以绑定到具体席位（`team_member_message_channels`），此时入站消息
       * 直达该成员的私聊（并触发其执行），不再进团队群聊。
       *
       * 与团队绑定互斥（渠道独占），由绑定接口保证；这里只要查到成员绑定就
       * **不再走团队 fan-out**，避免同一条外部消息既进私聊又进群。
       */
      let memberLinks: Array<{ memberId: string }> = [];
      try {
        memberLinks = await (this.prisma as any).memberMessageChannel.findMany({
          where: { messageChannelId: channelRow.id },
          select: { memberId: true },
        });
      } catch {
        memberLinks = [];
      }

      // Resolve bound teams via join table — do NOT read MessageChannel.teamId
      // 成员绑定优先：已绑定席位时**短路**，不再查团队绑定（两者互斥，见上方注释）。
      let teamLinks: Array<{ teamId: string }> = [];
      if (memberLinks.length === 0) {
        try {
          teamLinks = await (this.prisma as any).teamMessageChannel.findMany({
            where: { messageChannelId: channelRow.id },
            select: { teamId: true },
          });
        } catch {
          teamLinks = [];
        }
      }

      /**
       * 消息策略的投递目标覆盖（config.messagePolicyRules[].targets）：
       * - mode='member' 且 member 非空 → 覆盖为单成员私聊（与团队互斥）
       * - mode='teams' 且 teams 非空 → 覆盖为指定团队列表（fan-out）
       * - 未配置（teams 空 / 无 member）→ 沿用渠道绑定（向下兼容）
       * 覆盖仅作用于本次消息，不改写渠道绑定关系。
       * 必须在「no teams bound」检查之前执行，否则策略指定目标但渠道未绑定会被误拦。
       */
      const policyTarget = (cmd as any).deliveryMeta?.deliveryTarget as
        | { mode: 'teams' | 'member'; teams?: string[]; member?: string }
        | undefined;
      if (policyTarget?.mode === 'member' && policyTarget.member) {
        memberLinks = [{ memberId: policyTarget.member }];
        teamLinks = [];
      } else if (
        policyTarget?.mode === 'teams' &&
        Array.isArray(policyTarget.teams) &&
        policyTarget.teams.length > 0
      ) {
        memberLinks = [];
        teamLinks = policyTarget.teams.map((teamId) => ({ teamId }));
      }

      if (memberLinks.length === 0 && teamLinks.length === 0) {
        await this.delivery.log(
          DELIVERY_DIRECTIONS.inbound,
          (cmd as any).kind ?? null,
          DELIVERY_STATUS.skipped,
          {
            channelId,
            externalId:
              (cmd as { dedupKey?: string }).dedupKey ??
              (cmd as { senderExternalId?: string }).senderExternalId ??
              null,
            error: 'no teams bound',
            payload: cmd as unknown,
            meta: {
              ...((cmd as any).deliveryMeta ?? {}),
              responseInfo: {
                httpStatus: 200,
                ok: false,
                delivered: false,
                error: 'no teams bound',
                targets: [],
              },
            },
          },
        );
        results.push({ ok: false });
        continue;
      }

      const boundTeamIds = teamLinks.map((l) => l.teamId);

      if (cmd.kind === 'post_message') {
        let anyOk = false;
        let lastInternalId: string | undefined;

        /**
         * **成员定向投递**（渠道绑定到席位时）：把消息写进该成员的私聊频道。
         *
         * `chatService.createMessage` 对私聊频道会自动走 team-mode 派发
         * （`isTeamPrivate` → dispatch 给对端成员），因此写库即完成「触发该成员执行」，
         * 无需额外 dispatch 调用。消息带上 `[WeCom:xxx|from …]` 前缀与 wecom 元数据，
         * 成员可用 `vteam_wecom_reply` 直接回复到企微。
         */
        if (memberLinks.length > 0) {
          const cmdAny = cmd as any;
          if (!this.chatService) {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'post_message',
              DELIVERY_STATUS.failed,
              {
                channelId,
                externalId: cmdAny.dedupKey ?? cmdAny.senderExternalId ?? null,
                error: 'chatService not available',
                payload: cmd as unknown,
                meta: cmdAny.deliveryMeta ?? undefined,
              },
            );
            results.push({ ok: false });
            continue;
          }
          const wecomUserId: string | undefined =
            cmdAny.wecomUserId ?? cmdAny.senderExternalId;
          const wecomUserName: string | undefined =
            cmdAny.wecomUserName ?? cmdAny.senderName;
          const channelDisplayLabel = wecomUserName || wecomUserId || '';
          // 与团队群聊分支同口径：入站即用 external_users.name 真人姓名，
          // 成员私聊场景下 agent 同样靠前缀认人，不能只给有损的 userid 后 4 位。
          let externalUser: { id: string; name: string | null } | null = null;
          if (this.externalUsers) {
            try {
              externalUser = await this.externalUsers.resolveInboundIdentity({
                externalId: wecomUserId ?? null,
                displayName: channelDisplayLabel || null,
                source: (channelRow as any).type ?? null,
              });
            } catch (e) {
              this.logger.warn(
                `resolveInboundIdentity failed (member DM) channel=${channelId}: ${(e as Error).message}`,
              );
            }
          }
          const displayLabel =
            externalUser?.name?.trim() || channelDisplayLabel;
          const chattype: string | undefined = cmdAny.chattype;
          const rawText: string = String(cmdAny.text ?? '');
          const wecomSource = chattype === 'group' ? '群聊' : '私聊';
          // [WeCom:] 前缀是企微专属协议标记：worker-dispatcher 据此注入企微提示词。
          // Gitee/GitHub/通用 webhook 消息绝不能带，否则 agent 被误导去用 wecom_reply。
          const isWecomChannel =
            (channelRow as any).type === MESSAGE_CHANNEL_TYPES.wecom_aibot;
          const inboundText =
            isWecomChannel && displayLabel
              ? `[WeCom:${displayLabel}|from ${wecomSource}] ${rawText}`
              : rawText;
          const pushChatId: string | null = isWecomChannel
            ? cmdAny.chatid || wecomUserId || null
            : null;

          let memberOk = false;
          for (const link of memberLinks) {
            const dedupKey = cmdAny.dedupKey
              ? `${cmdAny.dedupKey}_${link.memberId}`
              : null;
            if (dedupKey) {
              const r = await this.delivery.tryBeginIngest(channelId, dedupKey);
              if (r.duplicate) continue;
            }
            try {
              const dm = await this.chatService.ensureMemberDmChannel(
                link.memberId,
              );
              const res = await this.chatService.createMessage(
                dm.id,
                '__external__',
                {
                  text: inboundText,
                  ...(pushChatId ? { externalChatId: String(pushChatId) } : {}),
                  ...(cmdAny.attachmentUrl
                    ? {
                        attachmentUrl: cmdAny.attachmentUrl,
                        attachmentName: cmdAny.attachmentName ?? null,
                        attachmentType: cmdAny.attachmentType ?? null,
                      }
                    : {}),
                } as any,
                {
                  senderType: SENDER_TYPE.external,
                  senderId: displayLabel || null,
                  ...(externalUser ? { externalUserId: externalUser.id } : {}),
                },
              );
              const internalMessageId = (res as { message?: { id?: string } })
                ?.message?.id;
              if (internalMessageId) {
                lastInternalId = internalMessageId;
                memberOk = true;
              }
              await this.delivery.log(
                DELIVERY_DIRECTIONS.inbound,
                'post_message',
                DELIVERY_STATUS.ok,
                {
                  channelId,
                  externalId: dedupKey,
                  payload: cmd as unknown,
                  meta: {
                    ...(cmdAny.deliveryMeta ?? {}),
                    responseInfo: {
                      httpStatus: 200,
                      ok: true,
                      delivered: true,
                      internalMessageId,
                      target: { type: 'member_dm', memberId: link.memberId },
                    },
                  } as any,
                },
              );
            } catch (e) {
              this.logger.warn(
                `成员定向投递失败 channel=${channelId} member=${link.memberId}: ${(e as Error).message}`,
              );
              await this.delivery.log(
                DELIVERY_DIRECTIONS.inbound,
                'post_message',
                DELIVERY_STATUS.failed,
                {
                  channelId,
                  externalId: dedupKey,
                  error: (e as Error).message ?? String(e),
                  payload: cmd as unknown,
                  meta: {
                    ...(cmdAny.deliveryMeta ?? {}),
                    responseInfo: {
                      httpStatus: 200,
                      ok: false,
                      delivered: false,
                      error: (e as Error).message ?? String(e),
                      target: { type: 'member_dm', memberId: link.memberId },
                    },
                  } as any,
                },
              );
            }
          }
          results.push({ ok: memberOk, internalMessageId: lastInternalId });
          continue;
        }

        // 外部发送者的渠道原始身份（fan-out 到多个团队时只解析一次，同一入站
        // 消息在不同群里是同一个外部人；展示名/稳定 userid 全命令一致）。
        const cmdAny = cmd as any;
        const wecomUserId: string | undefined =
          cmdAny.wecomUserId ?? cmdAny.senderExternalId;
        const wecomUserName: string | undefined =
          cmdAny.wecomUserName ?? cmdAny.senderName;
        // 渠道原始展示名：企微协议只给 userid，`resolveSenderName` 降级成
        // `企微用户-<后4位>`（有损、可碰撞），不可作为身份名交给 agent。
        const channelDisplayLabel = wecomUserName || wecomUserId || '';
        // 目录沉淀（external-users）：解析/创建 external_users 实体。失败不阻断
        // 入站——消息是业务事实，directory 只是增强（external_user_id 留空，
        // 历史可回填）；否则一次目录异常会把整条外部消息吞掉。
        let externalUser: { id: string; name: string | null } | null = null;
        if (this.externalUsers) {
          try {
            externalUser = await this.externalUsers.resolveInboundIdentity({
              externalId: wecomUserId ?? null,
              displayName: channelDisplayLabel || null,
              source: (channelRow as any).type ?? null,
            });
          } catch (e) {
            this.logger.warn(
              `resolveInboundIdentity failed channel=${channelId}: ${(e as Error).message}`,
            );
          }
        }
        // 真人姓名优先：external_users.name 是人工维护的姓名（如「郭龙」），
        // 入站时拼进 [WeCom:...] 前缀与 senderId，agent 才能直接认出是谁，
        // 不再靠 externalUsers 目录去猜、把郭工叫成罗工。没有维护姓名时退回
        // 渠道展示名（保留既有行为）。
        const displayLabel = externalUser?.name?.trim() || channelDisplayLabel;

        for (const teamId of boundTeamIds) {
          const groupChannel = await (this.prisma as any).chatChannel.findFirst(
            {
              where: { teamId, type: CHANNEL_TYPE.team_group, deletedAt: null },
            },
          );
          if (!groupChannel) {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'post_message',
              DELIVERY_STATUS.rejected,
              {
                channelId,
                externalId:
                  (cmd as { dedupKey?: string }).dedupKey ??
                  (cmd as { senderExternalId?: string }).senderExternalId ??
                  null,
                error: 'team_group channel not found',
                payload: cmd as unknown,
                meta: cmdAny.deliveryMeta ?? undefined,
              },
            );
            continue;
          }

          const rawDedup =
            (cmd as { dedupKey?: string }).dedupKey ??
            (cmd as { senderExternalId?: string }).senderExternalId ??
            null;
          const dedupKey = rawDedup ? `${rawDedup}_${teamId}` : null;

          let ingressId: string | undefined;
          if (dedupKey) {
            const r = await this.delivery.tryBeginIngest(channelId, dedupKey);
            if (r.duplicate) {
              await this.delivery.log(
                DELIVERY_DIRECTIONS.inbound,
                'post_message',
                DELIVERY_STATUS.skipped,
                {
                  channelId,
                  externalId: dedupKey,
                  error: 'duplicate',
                  payload: cmd as unknown,
                  meta: cmdAny.deliveryMeta ?? undefined,
                },
              );
              continue;
            }
            ingressId = r.id;
          }

          if (!this.chatService) {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'post_message',
              DELIVERY_STATUS.failed,
              {
                channelId,
                externalId: dedupKey,
                error: 'chatService not available',
                payload: cmd as unknown,
                meta: cmdAny.deliveryMeta ?? undefined,
              },
            );
            continue;
          }

          try {
            const chattype: string | undefined = cmdAny.chattype;
            const rawText: string = String(cmdAny.text ?? '');
            // 前缀携带会话来源（协议 chattype：group/single），供 agent 判断回复场景；
            // 解析方（worker-dispatcher）按 | 切分，展示名可能含 |，故取最后一个 |。
            const wecomSource = chattype === 'group' ? '群聊' : '私聊';
            // 同成员私聊分支：只有企微渠道才加 [WeCom:] 标记与 wecom meta，
            // 避免 Gitee / GitHub / 通用 webhook 被误判为企微消息。
            const isWecomChannel =
              (channelRow as any).type === MESSAGE_CHANNEL_TYPES.wecom_aibot;
            const inboundText =
              isWecomChannel && displayLabel
                ? `[WeCom:${displayLabel}|from ${wecomSource}] ${rawText}`
                : rawText;
            const wecomMeta =
              isWecomChannel && wecomUserId
                ? {
                    wecomUserId,
                    wecomUserName: wecomUserName ?? wecomUserId,
                    chattype: chattype ?? null,
                  }
                : null;
            // 主动推送的会话锚点：企微推送 API 的 chatid 语义是「群聊填群 chatid，
            // 单聊填接收人 userid」，而入站帧的 chatid 仅群聊返回 ⇒ 私聊此前恒无锚点，
            // 出站解析器只能回落到频道级「最后说话人」地址，多用户并发时错投。
            // 故群聊取 chatid，私聊取发送者 userid（wecomUserId 已含 senderExternalId 兜底）；
            // 全缺则整字段不下发，避免落库空串被出站误判为「已锚定」。
            const pushChatId: string | null = isWecomChannel
              ? cmdAny.chatid || wecomUserId || null
              : null;
            const res = await this.chatService.createMessage(
              groupChannel.id,
              '__external__',
              {
                text: inboundText,
                ...(pushChatId ? { externalChatId: String(pushChatId) } : {}),
                ...(cmdAny.attachmentUrl
                  ? {
                      attachmentUrl: cmdAny.attachmentUrl,
                      attachmentName: cmdAny.attachmentName ?? null,
                      attachmentType: cmdAny.attachmentType ?? null,
                    }
                  : {}),
              } as any,
              // senderId 承载外部发送者的**展示名**（企微用户名，缺省退回企微 userId）。
              // 此前恒传 null ⇒ 前端三路业务映射（agent/teamMember/instance）全落空 ⇒
              // 作者名 undefined + 角色标签回落硬编码 "developer"，企微消息被误显示为
              // 「开发者」。展示名须结构化落库，而非让前端去解析 `[WeCom:xxx]` 文本前缀。
              {
                senderType: SENDER_TYPE.external,
                senderId: displayLabel || null,
                // 外部用户目录指针：目录未沉淀成功时不下发（列留 NULL，消息照常落库）
                ...(externalUser ? { externalUserId: externalUser.id } : {}),
              },
            );
            const internalMessageId = (res as { message?: { id?: string } })
              ?.message?.id;
            // 待应答账本（问题 2）：入站成功且已派发目标时，按「消息 × 席位」记账
            // （triggers 里的 dispatched 目标即应答者；无 @ 时就是主 Agent）。
            // 只记企微渠道：账本的清单注入与销账都围绕 [WeCom:] 协议标记。
            if (isWecomChannel && internalMessageId) {
              await this.recordExternalQuestions({
                teamId,
                channelId: groupChannel.id,
                messageId: internalMessageId,
                triggers: (
                  res as {
                    triggers?: Array<{
                      status?: string;
                      instanceId?: string | null;
                    }>;
                  }
                )?.triggers,
                senderName: displayLabel,
                externalUserId: externalUser?.id ?? null,
                wecomUserId: wecomUserId ?? null,
                externalChatId: pushChatId,
                rawText,
              });
            }
            if (ingressId) {
              await this.delivery.finish(
                ingressId,
                DELIVERY_STATUS.ok,
                null,
                cmd as unknown,
                {
                  internalMessageId,
                  ...wecomMeta,
                  ...(cmdAny.deliveryMeta ?? {}),
                  responseInfo: {
                    httpStatus: 200,
                    ok: true,
                    delivered: true,
                    internalMessageId,
                    target: {
                      type: 'team_group',
                      teamId,
                      channelId: groupChannel.id,
                    },
                  },
                } as unknown,
              );
            } else {
              await this.delivery.log(
                DELIVERY_DIRECTIONS.inbound,
                'post_message',
                DELIVERY_STATUS.ok,
                {
                  channelId,
                  externalId: dedupKey,
                  payload: cmd as unknown,
                  meta: {
                    internalMessageId,
                    ...wecomMeta,
                    ...(cmdAny.deliveryMeta ?? {}),
                    responseInfo: {
                      httpStatus: 200,
                      ok: true,
                      delivered: true,
                      internalMessageId,
                      target: {
                        type: 'team_group',
                        teamId,
                        channelId: groupChannel.id,
                      },
                    },
                  } as unknown,
                },
              );
            }

            anyOk = true;
            if (internalMessageId) lastInternalId = internalMessageId;
          } catch (e) {
            const errMsg = (e as Error).message ?? String(e);
            const failMeta: Record<string, any> = {
              ...(cmdAny.deliveryMeta ?? {}),
              responseInfo: {
                httpStatus: 200,
                ok: false,
                delivered: false,
                error: errMsg,
                target: {
                  type: 'team_group',
                  teamId,
                  channelId: groupChannel.id,
                },
              },
            };
            if (ingressId) {
              await this.delivery.finish(
                ingressId,
                DELIVERY_STATUS.failed,
                errMsg,
                cmd as unknown,
                failMeta,
              );
            } else {
              await this.delivery.log(
                DELIVERY_DIRECTIONS.inbound,
                'post_message',
                DELIVERY_STATUS.failed,
                {
                  channelId,
                  externalId: dedupKey,
                  error: errMsg,
                  payload: cmd as unknown,
                  meta: failMeta,
                },
              );
            }
          }
        }

        // 活跃时间刷新：一次入站（可能 fan-out 多个团队）成功后只 touch 一次；
        // 失败静默（消息已落库，目录时间字段刷新失败不影响投递结果，下次入站自愈）。
        if (anyOk && externalUser && this.externalUsers) {
          try {
            await this.externalUsers.touchActivity(externalUser.id);
          } catch (e) {
            this.logger.warn(
              `touchActivity failed externalUser=${externalUser.id}: ${(e as Error).message}`,
            );
          }
        }

        if (anyOk) {
          results.push({ ok: true, internalMessageId: lastInternalId });
        } else {
          // If no task succeeded, result is false (already logged per-task)
          // Avoid double-log; results length already one per command.
          results.push({ ok: false });
        }
        continue;
      }

      if (cmd.kind === 'card_action') {
        const aqId = (cmd as any).aqId;
        const action = (cmd as any).action;
        // Helper to forward selection to the task's team group so the model sees it
        const forwardSelectionToChat = async (
          taskIdForChat: string | null | undefined,
          opIdForChat: string | undefined,
          opNameForChat: string,
        ) => {
          if (!taskIdForChat || !this.chatService) return;
          try {
            const task = await this.prisma.task.findUnique({
              where: { id: taskIdForChat },
              select: { teamId: true },
            });
            const taskTeamId = task?.teamId ?? null;
            if (!taskTeamId) {
              this.logger.warn(
                `card_action forward miss team group taskId=${taskIdForChat}`,
              );
              return;
            }
            const groupChannel = await (
              this.prisma as any
            ).chatChannel.findFirst({
              where: {
                teamId: taskTeamId,
                type: CHANNEL_TYPE.team_group,
                deletedAt: null,
              },
            });
            if (!groupChannel) {
              this.logger.warn(
                `card_action forward miss team group taskId=${taskIdForChat}`,
              );
              return;
            }
            const display = opNameForChat || opIdForChat || '用户';
            // Format mirrors expectation: "GuoLong 选择了: 能, 选项ID:1" plus button key for debugging
            const chatText = `[WeCom:${display}] 选择了: ${action} (选项ID:${action} aqId:${aqId} 按钮Key:${aqId}:${action} 操作者:${opIdForChat ?? display})`;
            await this.chatService.createMessage(
              groupChannel.id,
              '__external__',
              { text: chatText } as any,
              { senderType: SENDER_TYPE.external, senderId: null },
            );
            this.logger.log(
              `card_action forwarded to chat channel=${groupChannel.id} taskId=${taskIdForChat} text=${chatText.slice(0, 200)}`,
            );
          } catch (e) {
            this.logger.warn(
              `card_action forward to chat failed aqId=${aqId} taskId=${taskIdForChat}: ${(e as Error).message}`,
            );
          }
        };
        const qRow = await (this.prisma as any).agentQuestion.findUnique({
          where: { id: aqId },
        });
        if (!qRow) {
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.rejected,
            {
              channelId,
              externalId: aqId,
              error: 'question not found',
              payload: cmd as unknown,
            },
          );
          // Still forward selection to task chat for generic template_card interactions so model sees it even without pending question
          try {
            // Use the question's task as fallback (team-based binding: question's task belongs to bound team)
            const fallbackTaskId = qRow?.taskId ?? null;
            const opIdFb = (cmd as any).operatorExternalId as
              string | undefined;
            const opNameFb =
              ((cmd as any).operatorExternalName as string | undefined) ??
              ((cmd as any).operatorName as string | undefined) ??
              opIdFb ??
              '';
            await forwardSelectionToChat(fallbackTaskId, opIdFb, opNameFb);
          } catch {}
          results.push({ ok: false });
          continue;
        }
        if (qRow.status !== AGENT_QUESTION_STATUS.PENDING) {
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.skipped,
            {
              channelId,
              externalId: aqId,
              error: `status ${qRow.status} not pending`,
              payload: cmd as unknown,
            },
          );
          results.push({ ok: false });
          continue;
        }
        // Check if question's task belongs to one of the bound teams
        if (qRow.taskId) {
          let taskTeamId: string | null = null;
          try {
            const task = await (this.prisma as any).task.findUnique({
              where: { id: qRow.taskId },
              select: { teamId: true },
            });
            taskTeamId = task?.teamId ?? null;
          } catch {
            taskTeamId = null;
          }
          if (!taskTeamId || !boundTeamIds.includes(taskTeamId)) {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'card_action',
              DELIVERY_STATUS.rejected,
              {
                channelId,
                externalId: aqId,
                error: 'team mismatch',
                payload: cmd as unknown,
              },
            );
            results.push({ ok: false });
            continue;
          }
        }
        const age = Date.now() - new Date(qRow.createdAt).getTime();
        if (age > QUESTION_PENDING_TTL_MS) {
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.skipped,
            {
              channelId,
              externalId: aqId,
              error: 'expired',
              payload: cmd as unknown,
            },
          );
          results.push({ ok: false });
          continue;
        }
        if (qRow.kind === AGENT_QUESTION_KINDS.PERMISSION) {
          if (action !== 'approve' && action !== 'reject') {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'card_action',
              DELIVERY_STATUS.rejected,
              {
                channelId,
                externalId: aqId,
                error: `invalid action ${action} for permission`,
                payload: cmd as unknown,
              },
            );
            results.push({ ok: false });
            continue;
          }
        } else if (qRow.kind === AGENT_QUESTION_KINDS.QUESTION) {
          if (!action) {
            await this.delivery.log(
              DELIVERY_DIRECTIONS.inbound,
              'card_action',
              DELIVERY_STATUS.rejected,
              {
                channelId,
                externalId: aqId,
                error: 'missing action for question',
                payload: cmd as unknown,
              },
            );
            results.push({ ok: false });
            continue;
          }
        } else {
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.rejected,
            {
              channelId,
              externalId: aqId,
              error: `unknown kind ${qRow.kind}`,
              payload: cmd as unknown,
            },
          );
          results.push({ ok: false });
          continue;
        }

        if (!this.questionsService) {
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.failed,
            {
              channelId,
              externalId: aqId,
              error: 'questionsService not available',
              payload: cmd as unknown,
            },
          );
          results.push({ ok: false });
          continue;
        }
        const opId = (cmd as any).operatorExternalId as string | undefined;
        const opName =
          ((cmd as any).operatorExternalName as string | undefined) ??
          ((cmd as any).operatorName as string | undefined) ??
          opId ??
          '';
        const opChattype = (cmd as any).chattype as string | undefined;
        const opChatId = (cmd as any).chatId as string | undefined;
        try {
          const adapter = this.registry?.get?.('wecom_aibot') as unknown as
            | {
                setPendingOperatorForTask?: (
                  taskId: string,
                  info: {
                    channelId: string;
                    fromUserId: string;
                    fromUserName: string;
                    chattype?: string;
                    chatid?: string;
                    aqId?: string;
                  },
                ) => void;
                setPendingOperatorForAq?: (
                  aqId: string,
                  info: {
                    channelId: string;
                    fromUserId: string;
                    fromUserName: string;
                    chattype?: string;
                    chatid?: string;
                  },
                ) => void;
              }
            | undefined;
          if (adapter && opId && qRow.taskId) {
            if (typeof adapter.setPendingOperatorForTask === 'function') {
              adapter.setPendingOperatorForTask(qRow.taskId, {
                channelId,
                fromUserId: opId,
                fromUserName: opName || opId,
                chattype: opChattype,
                chatid: opChatId,
                aqId,
              });
            } else if (typeof adapter.setPendingOperatorForAq === 'function') {
              adapter.setPendingOperatorForAq(aqId, {
                channelId,
                fromUserId: opId,
                fromUserName: opName || opId,
                chattype: opChattype,
                chatid: opChatId,
              });
            }
            this.logger.log(
              `card_action stored pending operator taskId=${qRow.taskId} aqId=${aqId} op=${opId} name=${opName} chattype=${opChattype ?? ''}`,
            );
          }
        } catch (e) {
          this.logger.warn(
            `store pending operator failed aqId=${aqId}: ${(e as Error).message}`,
          );
        }
        try {
          if (qRow.kind === AGENT_QUESTION_KINDS.PERMISSION) {
            const response = action === 'approve' ? 'once' : 'reject';
            await this.questionsService.reply(
              aqId,
              { response } as any,
              '__external__',
            );
          } else {
            /**
             * 多选支持（2026-11-13）：投票卡 mode=1 时用户可勾多项，回调里
             * `cmd.actions` 带全部 label；answers 是「每个 question 一组 label」，
             * 故同一 question 的多项要放进**同一个内层数组**。
             */
            const selectedActions: string[] = Array.isArray(
              (cmd as any).actions,
            )
              ? (cmd as any).actions.filter(
                  (x: unknown): x is string =>
                    typeof x === 'string' && x.length > 0,
                )
              : [];
            const answers = [
              selectedActions.length > 0 ? selectedActions : [action],
            ];
            await this.questionsService.reply(
              aqId,
              { answers } as any,
              '__external__',
            );
          }
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.ok,
            {
              channelId,
              externalId: aqId,
              payload: cmd as unknown,
              meta: {
                action,
                operatorExternalId: opId ?? null,
                operatorExternalName: opName ?? null,
                chattype: opChattype ?? null,
                taskId: qRow.taskId ?? null,
              } as unknown,
            },
          );
          await forwardSelectionToChat(qRow.taskId, opId, opName);
          results.push({ ok: true });
        } catch (e) {
          const errMsg = (e as Error).message ?? String(e);
          await this.delivery.log(
            DELIVERY_DIRECTIONS.inbound,
            'card_action',
            DELIVERY_STATUS.failed,
            {
              channelId,
              externalId: aqId,
              error: errMsg,
              payload: cmd as unknown,
            },
          );
          results.push({ ok: false });
        }
        continue;
      }

      await this.delivery.log(
        DELIVERY_DIRECTIONS.inbound,
        (cmd as { kind?: string }).kind ?? null,
        DELIVERY_STATUS.rejected,
        { channelId, error: 'unknown command kind', payload: cmd as unknown },
      );
      results.push({ ok: false });
    }
    return { results };
  }

  /**
   * 待应答账本记账（问题 2）：对一条外部入站消息的每个已派发目标席位记一行。
   *
   * - 只记 dispatched（no_session/agent_removed/agent_disabled 没有应答者）；
   * - triggers 缺失（旧装配/精简实现）不记；
   * - 记账失败不得影响入站投递结果（账本是增强，业务事实已落库）。
   */
  private async recordExternalQuestions(input: {
    teamId: string;
    channelId: string;
    messageId: string;
    triggers?: Array<{ status?: string; instanceId?: string | null }>;
    senderName: string;
    externalUserId: string | null;
    wecomUserId: string | null;
    externalChatId: string | null;
    rawText: string;
  }): Promise<void> {
    if (!this.externalQuestions) return;
    const dispatched = (input.triggers ?? []).filter(
      (t) => t.status === 'dispatched' && !!t.instanceId,
    );
    for (const t of dispatched) {
      try {
        await this.externalQuestions.recordInbound({
          teamId: input.teamId,
          channelId: input.channelId,
          messageId: input.messageId,
          toInstanceId: t.instanceId as string,
          senderName: input.senderName,
          externalUserId: input.externalUserId,
          externalUserIdRaw: input.wecomUserId,
          externalChatId: input.externalChatId,
          bodyPreview: input.rawText,
        });
      } catch (e) {
        this.logger.warn(
          `待答账本记账失败 message=${input.messageId} seat=${t.instanceId}: ${(e as Error).message}`,
        );
      }
    }
  }
}
