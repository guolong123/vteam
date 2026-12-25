import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { NotificationRegistryService } from '../notifications/notification-registry.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import {
  NotificationAdapter,
  NotificationChannelResolved,
} from '../notifications/notification-adapter';
import {
  DELIVERY_DIRECTIONS,
  DELIVERY_STATUS,
} from '../notifications/notification.constants';
import { EVENT_TYPES } from '../common/constants/event.constants';
import {
  GLOBAL_NOTIFY_DELIVERY_KIND,
  GLOBAL_NOTIFY_TYPE,
  NOTIFICATION_BODY_EXCERPT,
  NOTIFICATION_ID_PREFIX,
} from './global-notify.constants';

/** 通知行对外 DTO（列表/SSE 共用；不含内部字段裁剪以外的逻辑）。 */
export interface NotificationDto {
  id: string;
  type: string;
  title: string;
  body: string | null;
  teamId: string | null;
  channelId: string | null;
  messageId: string | null;
  readAt: string | null;
  createdAt: string;
}

/** 触发器 1 入参：消息落库后回灌（chat.service / platform-mcp 两条链路）。 */
export interface MessageMentionEvent {
  messageId: string;
  channelId: string;
  teamId: string | null;
  senderType: string;
  senderId: string | null;
  /** senderType='user' 时的平台用户 id（自 @ 自身不通知）。 */
  senderUserId?: string | null;
  mentions: unknown;
  bodyText: string;
}

/** 触发器 2 入参：团队全停 episode（scheduler 判定宽限期后调用）。 */
export interface TeamStoppedEvent {
  teamId: string;
  teamName: string;
  workspaceId: string;
  /** episode 幂等键组成部分（idle episode 开始时刻 ISO）。 */
  episodeKey: string;
  userIds: string[];
}

interface MentionEntry {
  type?: string;
  userId?: string;
}

function excerpt(text: string, max: number): string {
  const trimmed = (text ?? '').trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}

/** 免打扰时段判定（HH:mm 字符串比较；跨零点区间正确回绕）。 */
export function isWithinQuietWindow(
  quietEnabled: boolean,
  quietFrom: string,
  quietTo: string,
  now: Date,
): boolean {
  if (!quietEnabled) return false;
  const pad = (n: number) => String(n).padStart(2, '0');
  const cur = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  if (!/^\d{2}:\d{2}$/.test(quietFrom) || !/^\d{2}:\d{2}$/.test(quietTo)) {
    return false;
  }
  if (quietFrom <= quietTo) return cur >= quietFrom && cur < quietTo;
  // 跨零点（如 22:00–08:00）
  return cur >= quietFrom || cur < quietTo;
}

/**
 * 全局通知服务（global-notify 域）。
 *
 * 职责：
 * - 触发器 1（@提及）：onMessageCreated 解析 mentions，按接收人设置生成站内通知；
 * - 触发器 2（群内 Agent 全部停止）：createTeamStoppedNotifications 由 scheduler 在
 *   episode 宽限期满后调用（状态机去重在 scheduler，本服务只负责落库/推送）；
 * - 站内通知 CRUD（列表/已读/清空/删除）+ 用户设置 + 用户级渠道绑定；
 * - 外部渠道推送：复用 notifications 域适配器（webhook / 企微群机器人），
 *   按绑定事件订阅过滤，失败只记 delivery log 不影响站内通知；
 * - SSE：notification.created 按 team scope 广播（无团队回落 global），
 *   payload.recipientUserId 供前端过滤（scope=all 连接的团队过滤见 realtime.service）。
 */
@Injectable()
export class GlobalNotifyService implements OnModuleInit {
  private readonly logger = new Logger(GlobalNotifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly idGen: IdGeneratorService,
    private readonly registry: NotificationRegistryService,
    private readonly delivery: NotificationDeliveryService,
  ) {}

  /** 进程启动：按库内 ntf_ 前缀纯数字序号最大值对齐（防容器重启后撞主键）。 */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(
      this.prisma.notification,
      NOTIFICATION_ID_PREFIX,
      this.idGen,
    );
  }

  /* ============================ 触发器 1：@提及 ============================ */

  /** 消息落库后的 mention 触发入口（fire-and-forget，绝不阻断消息主链路）。 */
  async onMessageCreated(event: MessageMentionEvent): Promise<void> {
    try {
      await this.dispatchMentions(event);
    } catch (err) {
      this.logger.warn(
        `onMessageCreated failed (message=${event.messageId}): ${(err as Error).message}`,
      );
    }
  }

  private async dispatchMentions(event: MessageMentionEvent): Promise<void> {
    const mentions: MentionEntry[] = Array.isArray(event.mentions)
      ? (event.mentions as MentionEntry[]).filter(
          (m) => m && typeof m === 'object',
        )
      : [];
    let sawUser = false;
    let sawAll = false;
    const userIds = new Set<string>();
    for (const m of mentions) {
      if (m.type === 'user' && typeof m.userId === 'string' && m.userId) {
        // 自己发的消息不通知自己
        if (event.senderType === 'user' && m.userId === event.senderUserId) {
          continue;
        }
        userIds.add(m.userId);
        sawUser = true;
      } else if (m.type === 'all' && event.teamId) {
        sawAll = true;
      }
    }
    if (sawAll && event.teamId) {
      // @所有人 → 团队内全部人类成员（与 parseGroupPostMentions 展开的 user mention
      // 同收件人集合时由 dedupKey 去重，不会双发）
      const members = await this.prisma.teamUserMember.findMany({
        where: { teamId: event.teamId },
        select: { userId: true },
      });
      for (const row of members) userIds.add(row.userId);
    }
    if (userIds.size === 0) return;

    // 接收人设置过滤（@我 → mentionMe；@所有人 → mentionAll；无设置行 = 默认开）
    const settings = await this.prisma.userNotificationSetting.findMany({
      where: { userId: { in: [...userIds] } },
    });
    const settingByUser = new Map(settings.map((s) => [s.userId, s]));
    const recipients: string[] = [];
    for (const userId of userIds) {
      const s = settingByUser.get(userId);
      const allowMe = sawUser && (s ? s.mentionMe : true);
      const allowAll = sawAll && (s ? s.mentionAll : true);
      if (allowMe || allowAll) recipients.push(userId);
    }
    if (recipients.length === 0) return;

    const senderName = await this.resolveSenderName(event);
    const title = sawUser
      ? `${senderName} 提到了你`
      : `${senderName} 提及了所有人`;
    const body = excerpt(event.bodyText, NOTIFICATION_BODY_EXCERPT);

    for (const userId of recipients) {
      const dedupKey = `${event.messageId}::${userId}`;
      const existing = await this.prisma.notification.findUnique({
        where: { dedupKey },
        select: { id: true },
      });
      if (existing) continue;
      const row = await this.prisma.notification.create({
        data: {
          id: await this.idGen.nextId(NOTIFICATION_ID_PREFIX),
          userId,
          type: GLOBAL_NOTIFY_TYPE.MENTION,
          title,
          body: body || null,
          teamId: event.teamId,
          channelId: event.channelId,
          messageId: event.messageId,
          dedupKey,
        },
      });
      await this.deliver(row);
    }
  }

  /** 发送者展示名：user → displayName；agent → 席位成员名 / Agent 名，兜底「Agent」。 */
  private async resolveSenderName(event: MessageMentionEvent): Promise<string> {
    try {
      if (event.senderType === 'user') {
        const user = event.senderUserId
          ? await this.prisma.user.findUnique({
              where: { id: event.senderUserId },
              select: { displayName: true },
            })
          : null;
        if (user?.displayName) return user.displayName;
      }
      if (event.senderType === 'agent' && event.senderId) {
        // 消息 senderId = agentId（worker-dispatcher/platform-mcp 一致）；
        // 展示名优先席位关联成员名，回退 Agent 名。
        const seat = await this.prisma.teamMember.findFirst({
          where: { agentId: event.senderId },
          select: {
            member: { select: { name: true } },
            agent: { select: { name: true } },
          },
        });
        if (seat?.member?.name) return seat.member.name;
        if (seat?.agent?.name) return seat.agent.name;
        const agent = await this.prisma.agent.findUnique({
          where: { id: event.senderId },
          select: { name: true },
        });
        if (agent?.name) return agent.name;
      }
    } catch (err) {
      // 展示名解析失败不阻断通知主链路
      this.logger.debug(
        `resolveSenderName failed: ${(err as Error)?.message ?? err}`,
      );
    }
    return event.senderType === 'user' ? '成员' : 'Agent';
  }

  /* ====================== 触发器 2：群内 Agent 全部停止 ====================== */

  async createTeamStoppedNotifications(
    event: TeamStoppedEvent,
  ): Promise<number> {
    if (event.userIds.length === 0) return 0;
    const settings = await this.prisma.userNotificationSetting.findMany({
      where: { userId: { in: event.userIds } },
    });
    const settingByUser = new Map(settings.map((s) => [s.userId, s]));
    const body = `团队群「${event.teamName}」的全部 Agent 已停止运行。`;
    let created = 0;
    for (const userId of event.userIds) {
      const s = settingByUser.get(userId);
      if (s && !s.groupStopped) continue;
      // dedupKey 含 userId：notifications.dedup_key 全局唯一且每接收人一行，
      // 不带 userId 会让第二个接收人被误判重复（实测踩过：recipients=1）。
      const dedupKey = `group_all_stopped::${event.teamId}::${event.episodeKey}::${userId}`;
      const existing = await this.prisma.notification.findUnique({
        where: { dedupKey },
        select: { id: true },
      });
      if (existing) continue;
      const row = await this.prisma.notification.create({
        data: {
          workspaceId: event.workspaceId,
          id: await this.idGen.nextId(NOTIFICATION_ID_PREFIX),
          userId,
          type: GLOBAL_NOTIFY_TYPE.GROUP_ALL_STOPPED,
          title: '群内 Agent 已全部停止',
          body,
          teamId: event.teamId,
          dedupKey,
        },
      });
      created += 1;
      await this.deliver(row);
    }
    return created;
  }

  /* ============================ 落库后推送 ============================ */

  /** 站内 SSE 广播 + 外部渠道 fan-out（互不阻断）。 */
  private async deliver(row: {
    id: string;
    userId: string;
    type: string;
    title: string;
    body: string | null;
    teamId: string | null;
    createdAt: Date;
  }): Promise<void> {
    const dto: NotificationDto = {
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      teamId: row.teamId,
      channelId: null,
      messageId: null,
      readAt: null,
      createdAt: row.createdAt
        ? row.createdAt.toISOString()
        : new Date().toISOString(),
    };
    // SSE：有团队按 team scope（scope=all 连接按可见团队过滤放行），无团队回落 global
    try {
      await this.realtime.broadcast(
        EVENT_TYPES.NOTIFICATION_CREATED,
        { notification: { ...dto, recipientUserId: row.userId } },
        row.teamId ? { type: 'team', id: row.teamId } : { type: 'global' },
      );
    } catch (err) {
      this.logger.warn(`SSE broadcast failed: ${(err as Error).message}`);
    }
    // 外部渠道推送（免打扰时段只站内、不推外部）
    try {
      const setting = await this.prisma.userNotificationSetting.findUnique({
        where: { userId: row.userId },
      });
      if (
        setting &&
        isWithinQuietWindow(
          setting.quietEnabled,
          setting.quietFrom,
          setting.quietTo,
          new Date(),
        )
      ) {
        return;
      }
      await this.fanOutToChannels(row);
    } catch (err) {
      this.logger.warn(
        `external fan-out failed (notification=${row.id}): ${(err as Error).message}`,
      );
    }
  }

  private async fanOutToChannels(row: {
    id: string;
    userId: string;
    type: string;
    title: string;
    body: string | null;
  }): Promise<void> {
    const bindings = await this.prisma.userNotificationChannel.findMany({
      where: { userId: row.userId },
    });
    if (bindings.length === 0) return;
    const channels = await this.prisma.notificationChannel.findMany({
      where: {
        id: { in: bindings.map((b) => b.notificationChannelId) },
        enabled: true,
      },
    });
    const channelById = new Map(channels.map((c) => [c.id, c]));
    for (const binding of bindings) {
      const subscribed =
        row.type === GLOBAL_NOTIFY_TYPE.MENTION
          ? binding.mentionEnabled
          : binding.groupStoppedEnabled;
      if (!subscribed) continue;
      const channel = channelById.get(binding.notificationChannelId);
      if (!channel) continue;
      const adapter: NotificationAdapter | undefined = this.registry.get(
        channel.type,
      );
      if (!adapter) continue;
      const resolved: NotificationChannelResolved = {
        id: channel.id,
        type: channel.type,
        name: channel.name,
        config: (channel.config ?? {}) as Record<string, any>,
        secrets: (channel.secrets ?? {}) as Record<string, any>,
        enabled: channel.enabled,
        lastStatus: channel.lastStatus,
        lastError: channel.lastError,
      };
      const text = `**【${row.title}】**\n\n${row.body ?? ''}`;
      try {
        const res = await adapter.sendOutbound(resolved, {
          kind: 'markdown',
          title: row.title,
          text,
        });
        await this.delivery.log(
          DELIVERY_DIRECTIONS.outbound,
          GLOBAL_NOTIFY_DELIVERY_KIND,
          DELIVERY_STATUS.ok,
          {
            channelId: channel.id,
            externalId: res.externalId,
            payload: { notificationId: row.id, recipientUserId: row.userId },
          },
        );
      } catch (err) {
        await this.delivery.log(
          DELIVERY_DIRECTIONS.outbound,
          GLOBAL_NOTIFY_DELIVERY_KIND,
          DELIVERY_STATUS.failed,
          {
            channelId: channel.id,
            error: (err as Error).message?.slice(0, 500),
            payload: { notificationId: row.id, recipientUserId: row.userId },
          },
        );
      }
    }
  }

  /* ============================ 站内通知 CRUD ============================ */

  async list(
    userId: string,
    opts: { type?: string; status?: 'unread' | 'read'; limit?: number },
  ): Promise<{ items: NotificationDto[]; unread: number }> {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    const where: Record<string, unknown> = { userId };
    if (opts.type) where.type = opts.type;
    if (opts.status === 'unread') where.readAt = null;
    if (opts.status === 'read') where.readAt = { not: null };
    const rows = await this.prisma.notification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    const unread = await this.prisma.notification.count({
      where: { userId, readAt: null },
    });
    return { items: rows.map((r) => this.toDto(r)), unread };
  }

  async markRead(userId: string, ids?: string[]): Promise<number> {
    const where: Record<string, unknown> = { userId, readAt: null };
    if (ids && ids.length > 0) where.id = { in: ids };
    const res = await this.prisma.notification.updateMany({
      where,
      data: { readAt: new Date() },
    });
    return res.count;
  }

  async markAllRead(userId: string): Promise<number> {
    return this.markRead(userId);
  }

  /** 清空已读通知（删除已读行）。 */
  async clearRead(userId: string): Promise<number> {
    const res = await this.prisma.notification.deleteMany({
      where: { userId, readAt: { not: null } },
    });
    return res.count;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const res = await this.prisma.notification.deleteMany({
      where: { userId, id },
    });
    return res.count > 0;
  }

  private toDto(r: {
    id: string;
    type: string;
    title: string;
    body: string | null;
    teamId: string | null;
    channelId: string | null;
    messageId: string | null;
    readAt: Date | null;
    createdAt: Date;
  }): NotificationDto {
    return {
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body,
      teamId: r.teamId,
      channelId: r.channelId,
      messageId: r.messageId,
      readAt: r.readAt ? r.readAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    };
  }

  /* ============================ 用户设置 ============================ */

  private defaultSettings(userId: string) {
    return {
      userId,
      mentionMe: true,
      mentionAll: true,
      groupStopped: true,
      quietEnabled: false,
      quietFrom: '22:00',
      quietTo: '08:00',
    };
  }

  async getSettings(userId: string) {
    const row =
      (await this.prisma.userNotificationSetting.findUnique({
        where: { userId },
      })) ??
      (await this.prisma.userNotificationSetting.create({
        data: this.defaultSettings(userId),
      }));
    return row;
  }

  async updateSettings(
    userId: string,
    patch: Partial<{
      mentionMe: boolean;
      mentionAll: boolean;
      groupStopped: boolean;
      quietEnabled: boolean;
      quietFrom: string;
      quietTo: string;
    }>,
  ) {
    await this.getSettings(userId);
    const data: Record<string, unknown> = {};
    for (const key of [
      'mentionMe',
      'mentionAll',
      'groupStopped',
      'quietEnabled',
      'quietFrom',
      'quietTo',
    ] as const) {
      if (patch[key] !== undefined) data[key] = patch[key];
    }
    return this.prisma.userNotificationSetting.update({
      where: { userId },
      data,
    });
  }

  /* ============================ 渠道绑定 ============================ */

  async listChannelBindings(userId: string) {
    const bindings = await this.prisma.userNotificationChannel.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    if (bindings.length === 0) return [];
    const channels = await this.prisma.notificationChannel.findMany({
      where: { id: { in: bindings.map((b) => b.notificationChannelId) } },
    });
    const channelById = new Map(channels.map((c) => [c.id, c]));
    return bindings
      .map((b) => {
        const ch = channelById.get(b.notificationChannelId);
        if (!ch) return null;
        return {
          notificationChannelId: ch.id,
          name: ch.name,
          type: ch.type,
          enabled: ch.enabled,
          lastStatus: ch.lastStatus,
          lastError: ch.lastError,
          mentionEnabled: b.mentionEnabled,
          groupStoppedEnabled: b.groupStoppedEnabled,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  async bindChannel(
    userId: string,
    input: {
      notificationChannelId: string;
      mentionEnabled?: boolean;
      groupStoppedEnabled?: boolean;
    },
  ) {
    const channel = await this.prisma.notificationChannel.findUnique({
      where: { id: input.notificationChannelId },
      select: { id: true },
    });
    if (!channel) {
      const err = new Error('NOTIFICATION_CHANNEL_NOT_FOUND');
      (err as Error & { code?: string }).code =
        'NOTIFICATION_CHANNEL_NOT_FOUND';
      throw err;
    }
    return this.prisma.userNotificationChannel.upsert({
      where: {
        userId_notificationChannelId: {
          userId,
          notificationChannelId: input.notificationChannelId,
        },
      },
      create: {
        userId,
        notificationChannelId: input.notificationChannelId,
        mentionEnabled: input.mentionEnabled ?? true,
        groupStoppedEnabled: input.groupStoppedEnabled ?? true,
      },
      update: {
        mentionEnabled: input.mentionEnabled,
        groupStoppedEnabled: input.groupStoppedEnabled,
      },
    });
  }

  async unbindChannel(userId: string, notificationChannelId: string) {
    const res = await this.prisma.userNotificationChannel.deleteMany({
      where: { userId, notificationChannelId },
    });
    return res.count > 0;
  }

  /** 测试发送：向已绑定渠道发一条测试通知（验证配置可用性）。 */
  async testChannel(userId: string, notificationChannelId: string) {
    const binding = await this.prisma.userNotificationChannel.findUnique({
      where: {
        userId_notificationChannelId: { userId, notificationChannelId },
      },
    });
    if (!binding) {
      const err = new Error('BINDING_NOT_FOUND');
      (err as Error & { code?: string }).code = 'BINDING_NOT_FOUND';
      throw err;
    }
    const channel = await this.prisma.notificationChannel.findUnique({
      where: { id: notificationChannelId },
    });
    if (!channel) {
      const err = new Error('NOTIFICATION_CHANNEL_NOT_FOUND');
      (err as Error & { code?: string }).code =
        'NOTIFICATION_CHANNEL_NOT_FOUND';
      throw err;
    }
    const adapter = this.registry.get(channel.type);
    if (!adapter) {
      const err = new Error('ADAPTER_NOT_FOUND');
      (err as Error & { code?: string }).code = 'ADAPTER_NOT_FOUND';
      throw err;
    }
    const resolved: NotificationChannelResolved = {
      id: channel.id,
      type: channel.type,
      name: channel.name,
      config: (channel.config ?? {}) as Record<string, any>,
      secrets: (channel.secrets ?? {}) as Record<string, any>,
      enabled: channel.enabled,
      lastStatus: channel.lastStatus,
      lastError: channel.lastError,
    };
    const res = await adapter.sendOutbound(resolved, {
      kind: 'markdown',
      title: '【VTeam】通知渠道测试',
      text: '这是一条来自全局通知设置页的测试消息，收到即代表渠道配置可用。',
    });
    await this.delivery.log(
      DELIVERY_DIRECTIONS.outbound,
      GLOBAL_NOTIFY_DELIVERY_KIND,
      DELIVERY_STATUS.ok,
      {
        channelId: channel.id,
        externalId: res.externalId,
        payload: { test: true, recipientUserId: userId },
      },
    );
    return { ok: true, externalId: res.externalId };
  }
}
