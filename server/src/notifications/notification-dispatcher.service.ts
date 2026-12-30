import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService, RealtimeEvent } from '../realtime/realtime.service';
import { CHANNEL_TYPE, EVENT_TYPES } from '../common/constants/event.constants';
import { NotificationRegistryService } from './notification-registry.service';
import { NotificationDeliveryService } from './notification-delivery.service';
import { EventBusService } from '../event-bus/event-bus.service';
import {
  NotificationChannelResolved,
  OutboundMessage,
} from './notification-adapter';
import {
  DELIVERY_DIRECTIONS,
  DELIVERY_STATUS,
  NOTIFICATION_EVENTS,
} from './notification.constants';

export function formatTaskStatusMarkdown(
  payload: {
    taskId?: string;
    from?: string | null;
    to?: string | null;
    fromStatus?: string | null;
    toStatus?: string | null;
    actorType?: string;
    actorId?: string;
  },
  title?: string,
): string {
  const from = payload.from ?? payload.fromStatus ?? null;
  const to = payload.to ?? payload.toStatus ?? null;
  const taskLabel = title
    ? `《${title}》`
    : `任务 ${payload.taskId ?? 'unknown'}`;
  const transition =
    from && to
      ? `状态从 \`${from}\` 变更为 \`${to}\``
      : to
        ? `状态变更为 \`${to}\``
        : from
          ? `状态从 \`${from}\` 变更`
          : '状态已变更';
  const actor = payload.actorType
    ? `（操作者：${payload.actorType}${payload.actorId ? `/${payload.actorId}` : ''}）`
    : '';
  return `【任务状态变更】${taskLabel} ${transition}${actor}`;
}

function formatQuestionText(question: Record<string, unknown>): string {
  const kind = question.kind as string | undefined;
  const content: any = (question as any).content ?? question;
  if (kind === 'permission') {
    const title =
      typeof content.title === 'string' ? content.title : '权限确认';
    const pattern =
      typeof content.pattern === 'string'
        ? content.pattern
        : typeof content.type === 'string'
          ? content.type
          : '';
    return `【权限请求】${title}${pattern ? ` - ${pattern}` : ''}（请前往Web处理）`;
  }
  if (kind === 'question' && Array.isArray(content.questions)) {
    const qs: any[] = content.questions;
    if (qs.length === 1) {
      const q0 = qs[0] ?? {};
      const qText =
        typeof q0.question === 'string'
          ? q0.question
          : typeof q0.header === 'string'
            ? q0.header
            : JSON.stringify(q0);
      const opts: any[] = Array.isArray(q0.options) ? q0.options : [];
      if (opts.length > 0) {
        const labels = opts
          .slice(0, 6)
          .map((o: any) =>
            typeof o === 'string'
              ? o
              : typeof o?.label === 'string'
                ? o.label
                : String(o ?? ''),
          )
          .join(' / ');
        return `【待确认】${qText}（选项：${labels}）`;
      }
      return `【待确认】${qText}`;
    }
    if (qs.length > 1) {
      return `【待确认】${qs.length}个问题待处理，请前往Web处理`;
    }
  }
  // fallback: try to extract human-readable text
  const maybeText =
    (question as any).text ??
    content.text ??
    content.header ??
    content.title ??
    null;
  if (typeof maybeText === 'string' && maybeText.trim().length > 0) {
    return `【待确认】${maybeText.trim()}`;
  }
  try {
    const json = JSON.stringify(question);
    return `【待确认】${json.slice(0, 500)}`;
  } catch (err) {
    void err;
    return '【待确认】请前往Web处理';
  }
}

/**
 * 渠道绑定域的可辨错误（缺陷 2）。
 *
 * `channel_send` 此前把「团队没绑定任何通知渠道」与「渠道名不存在」都笼统报成
 * 「无法解析当前任务上下文」，把模型引向错误方向（去查任务上下文而不是查渠道绑定）。
 * 这两个错误类把两种失败条件**分开**，并携带该团队**可用渠道清单**，
 * 由调用方（MCP 层）据此给出可直接照做的文案。
 */
export class NotificationChannelNotBoundError extends Error {
  constructor(
    readonly teamId: string,
    /** 该团队当前可用的渠道（id(name) 形态；未绑定时为空数组）。 */
    readonly available: string[],
  ) {
    super(`团队 ${teamId} 未绑定任何通知渠道`);
    this.name = 'NotificationChannelNotBoundError';
  }
}

export class NotificationChannelNotFoundError extends Error {
  constructor(
    readonly teamId: string,
    readonly target: string,
    /** 该团队当前可用的渠道（id(name) 形态）。 */
    readonly available: string[],
  ) {
    super(`渠道 ${target} 不存在或未绑定到团队 ${teamId}`);
    this.name = 'NotificationChannelNotFoundError';
  }
}

/**
 * Notifications are agent-decided via MCP, not auto-pushed.
 *
 * Inbound webhooks (generic/github/gitee/wecom) still post to task group via
 * MessageInboundService. Outbound webhook notification is NO LONGER auto-triggered
 * on task status change / agent reply / agent question. The agent must explicitly
 * call the MCP tool `channel_send` (which routes to `sendToChannelByIdOrName` /
 * `dispatchToChannel`) to push to a notification channel.
 *
 * WeCom (enterprise WeChat) inbound/outbound remains independent: private/group
 * replies go via WS direct reply (MessageAdapter.replyStream), not via this dispatcher.
 */
@Injectable()
export class NotificationDispatcherService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationDispatcherService.name);

  private readonly queues = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;

  /**
   * Auto-push disabled by default. Notifications are agent-decided via MCP only.
   * Set NOTIFICATION_AUTO_PUSH=true to re-enable legacy auto-dispatch (not recommended).
   */
  private readonly autoPushEnabled: boolean =
    process.env.NOTIFICATION_AUTO_PUSH === 'true';

  constructor(
    private readonly realtime: RealtimeService,
    private readonly prisma: PrismaService,
    private readonly registry: NotificationRegistryService,
    private readonly delivery: NotificationDeliveryService,
    @Optional()
    @Inject(forwardRef(() => EventBusService))
    private readonly eventBus?: EventBusService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.autoPushEnabled) {
      this.logger.log(
        'Notification auto-push disabled: outbound webhook notifications are agent-decided via MCP channel_send only (outbox publish still active)',
      );
    }
    this.unsubscribe = this.realtime.subscribe((event) => {
      void this.handle(event).catch((err: unknown) =>
        this.logger.error(
          `handle event ${event.type} failed: ${(err as Error).message}`,
        ),
      );
    });
  }

  onModuleDestroy(): void {
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch {}
      this.unsubscribe = null;
    }
    this.queues.clear();
  }

  async handle(event: RealtimeEvent): Promise<void> {
    // Decoupled: auto-push disabled by default. Agent must call channel_send MCP tool.
    // When auto-push is disabled we still publish to outbox, but skip auto-delivery.
    switch (event.type) {
      case EVENT_TYPES.TASK_STATUS_CHANGED:
      case NOTIFICATION_EVENTS.TASK_STATUS_CHANGED:
      case 'task.status.changed':
      case 'task.status_changed':
        await this.handleTaskStatusChanged(event);
        break;
      case EVENT_TYPES.AGENT_QUESTION:
      case NOTIFICATION_EVENTS.AGENT_QUESTION:
      case 'agent.question':
        await this.handleAgentQuestion(event);
        break;
      case EVENT_TYPES.CHAT_MESSAGE_NEW:
      case 'chat.message.new':
      case 'message_created':
      case NOTIFICATION_EVENTS.AGENT_REPLY:
      case 'agent.reply':
        await this.handleAgentReply(event);
        break;
      default:
        if (
          event.type === 'chat.message.new' ||
          event.type === 'message_created' ||
          event.type === NOTIFICATION_EVENTS.AGENT_REPLY
        ) {
          await this.handleAgentReply(event);
        }
        break;
    }
  }

  private async handleTaskStatusChanged(event: RealtimeEvent): Promise<void> {
    const payload = (event.payload ?? {}) as {
      taskId?: string;
      from?: string | null;
      to?: string | null;
      fromStatus?: string | null;
      toStatus?: string | null;
      actorType?: string;
      actorId?: string;
    };
    const taskId = payload.taskId;
    if (!taskId) return;

    await this.eventBus?.publish({
      type: NOTIFICATION_EVENTS.TASK_STATUS_CHANGED,
      source: 'notification-dispatcher.task_status_changed',
      taskId,
      teamId: await this.teamIdOfTask(taskId),
      payload: { ...(payload as Record<string, unknown>), taskId },
      bestEffort: true,
    });
    if (!this.autoPushEnabled) return;

    const channels = await this.resolveChannelsForTask(
      taskId,
      NOTIFICATION_EVENTS.TASK_STATUS_CHANGED,
    );
    if (channels.length === 0) return;

    const taskTitle = await this.resolveTaskTitle(taskId);
    const text = formatTaskStatusMarkdown(payload, taskTitle ?? undefined);
    const msg: OutboundMessage = { kind: 'markdown', text };

    for (const ch of channels) {
      void this.dispatchToChannel(ch, msg).catch(() => {});
    }
  }

  private async handleAgentQuestion(event: RealtimeEvent): Promise<void> {
    const payload = (event.payload ?? {}) as {
      question?: {
        managedMode?: boolean;
        managed?: boolean;
        status?: string;
        taskId?: string | null;
      } & Record<string, unknown>;
      managed?: boolean;
      managedMode?: boolean;
    };
    const question = (payload as any).question;
    const isManaged =
      question?.managedMode === true ||
      question?.managed === true ||
      (payload as any).managed === true ||
      (payload as any).managedMode === true;

    if (!question) return;
    if (isManaged) return;
    if (question.status !== undefined && question.status !== 'pending') return;

    const taskId: string | null =
      (question.taskId as string | null) ??
      (question as any).taskId ??
      (payload as any).taskId ??
      null;
    // P5：成员全局会话的 question 可无任务 —— 按成员渠道通知（Q26）。
    let memberId: string | null =
      ((question as any).memberId as string | undefined) ??
      ((payload as any).memberId as string | undefined) ??
      null;
    if (!memberId && (question as any).sessionId) {
      try {
        const session = await (this.prisma as any).session.findUnique({
          where: { id: (question as any).sessionId },
          select: { memberId: true },
        });
        memberId = session?.memberId ?? null;
      } catch (err) {
        void err;
        memberId = null;
      }
    }
    if (!taskId && !memberId) return;

    await this.eventBus?.publish({
      type: NOTIFICATION_EVENTS.AGENT_QUESTION,
      source: 'notification-dispatcher.agent_question',
      taskId: taskId ?? null,
      teamId: taskId ? await this.teamIdOfTask(taskId) : null,
      payload: { ...(payload as Record<string, unknown>), taskId, memberId },
      bestEffort: true,
    });
    if (!this.autoPushEnabled) return;

    const channels = memberId
      ? await this.resolveChannelsForMember(
          memberId,
          NOTIFICATION_EVENTS.AGENT_QUESTION,
        )
      : await this.resolveChannelsForTask(
          taskId as string,
          NOTIFICATION_EVENTS.AGENT_QUESTION,
        );
    if (channels.length === 0) return;

    const text = formatQuestionText(question as Record<string, unknown>);

    for (const ch of channels) {
      // wecom_group_robot text fallback if no card support: always use text/markdown via sendOutbound
      // For wecom_group_robot we force text fallback (no card)
      const msg: OutboundMessage = { kind: 'text', text };
      // If adapter supports question_card and channel is wecom_group_robot, we still fallback to text as required
      // (wecom_group_robot has no card support in notification adapter)
      void this.dispatchToChannel(ch, msg).catch(() => {});
    }
  }

  private async handleAgentReply(event: RealtimeEvent): Promise<void> {
    const payload = (event.payload ?? {}) as {
      message?: {
        senderType?: string;
        status?: string;
        content?: { text?: string; parts?: unknown[] } | string;
        text?: string;
        channelId?: string;
        taskId?: string;
      };
    };
    const payloadRaw = payload as Record<string, any>;
    // Private chat (wecom_aibot single / DM) must never trigger notification webhook.
    // Robust guard: check payload-level markers for private/single before any DB lookup.
    const isPrivatePayloadMarker = (() => {
      if (
        payloadRaw.channelType === 'private' ||
        payloadRaw.channelType === 'single'
      )
        return true;
      if (payloadRaw.chattype === 'single' || payloadRaw.chattype === 'private')
        return true;
      if (payloadRaw.chatType === 'single' || payloadRaw.chatType === 'private')
        return true;
      const ch = payloadRaw.channel as Record<string, any> | undefined;
      if (ch) {
        if (ch.type === 'private' || ch.type === 'single') return true;
        if (ch.channelType === 'private' || ch.channelType === 'single')
          return true;
        if (ch.chattype === 'single' || ch.chattype === 'private') return true;
      }
      const msg = payloadRaw.message as Record<string, any> | undefined;
      if (msg) {
        if (msg.channelType === 'private' || msg.channelType === 'single')
          return true;
        if (msg.chattype === 'single' || msg.chattype === 'private')
          return true;
        if (msg.chatType === 'single' || msg.chatType === 'private')
          return true;
        const msgCh = msg.channel as Record<string, any> | undefined;
        if (msgCh && (msgCh.type === 'private' || msgCh.type === 'single'))
          return true;
      }
      return false;
    })();
    if (isPrivatePayloadMarker) return;

    const message: any = payload.message ?? (payload as any);
    if (!message || typeof message !== 'object') return;

    // Also check message-level private markers (payload shape variants)
    if (
      message.channelType === 'private' ||
      message.channelType === 'single' ||
      message.chattype === 'single' ||
      message.chattype === 'private' ||
      message.chatType === 'single' ||
      message.chatType === 'private' ||
      message.channel?.type === 'private' ||
      message.channel?.type === 'single'
    ) {
      return;
    }

    const senderType = message.senderType;
    if (senderType !== 'agent') return;

    const status = message.status;
    if (
      status &&
      status !== 'sent' &&
      status !== 'final' &&
      status !== 'completed' &&
      status !== 'ok'
    ) {
      return;
    }

    // Private channel DB guard: if the message's channel is a private DM, skip notification entirely.
    // This is the authoritative check — vteam ChatChannel.type is 'private' vs 'team_group'.
    const channelIdCandidate: string | null =
      (typeof message.channelId === 'string' ? message.channelId : null) ??
      (typeof payloadRaw.channelId === 'string'
        ? payloadRaw.channelId
        : null) ??
      (typeof payloadRaw.channel?.id === 'string'
        ? payloadRaw.channel.id
        : null) ??
      (event.scopeType === 'channel' && typeof event.scopeId === 'string'
        ? event.scopeId
        : null);
    // P5：成员私聊（channel.memberId 非空）→ 走成员通知渠道，而不是整条跳过。
    let replyMemberId: string | null = null;
    if (channelIdCandidate) {
      try {
        const ch = await (this.prisma as any).chatChannel.findUnique({
          where: { id: channelIdCandidate },
          select: { type: true, memberId: true },
        });
        if (
          ch?.type === CHANNEL_TYPE.private ||
          ch?.type === 'private' ||
          ch?.type === 'single'
        ) {
          if (!ch?.memberId) return;
          replyMemberId = ch.memberId as string;
        }
      } catch {}
    }

    let text: string | undefined;
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (message.content && typeof message.content === 'object') {
      text = (message.content as { text?: string }).text;
      if (!text && (message.content as any).parts) {
        const parts = (message.content as any).parts as Array<{
          type?: string;
          text?: string;
        }>;
        if (Array.isArray(parts)) {
          text = parts
            .filter((p) => p.type === 'text')
            .map((p) => p.text ?? '')
            .join('');
        }
      }
    }
    if (!text) {
      text = message.text;
    }
    if (!text || typeof text !== 'string' || text.trim().length === 0) return;

    let taskId: string | null =
      message.taskId ?? (payload as any).taskId ?? null;
    if (!taskId && message.channelId) {
      try {
        const ch = await (this.prisma as any).chatChannel.findUnique({
          where: { id: message.channelId },
          select: { taskId: true },
        });
        taskId = ch?.taskId ?? null;
      } catch (err) {
        void err;
        taskId = null;
      }
    }
    if (!taskId && event.scopeType === 'channel' && event.scopeId) {
      try {
        const ch = await (this.prisma as any).chatChannel.findUnique({
          where: { id: event.scopeId },
          select: { taskId: true },
        });
        taskId = ch?.taskId ?? null;
      } catch {}
    }
    if (!taskId && event.scopeType === 'task' && event.scopeId) {
      taskId = event.scopeId;
    }
    if (!taskId && !replyMemberId) return;

    await this.eventBus?.publish({
      type: NOTIFICATION_EVENTS.AGENT_REPLY,
      source: 'notification-dispatcher.agent_reply',
      taskId: taskId ?? null,
      teamId: taskId ? await this.teamIdOfTask(taskId) : null,
      payload: {
        taskId,
        memberId: replyMemberId,
        channelId: channelIdCandidate,
        text: text.slice(0, 500),
      },
      bestEffort: true,
    });
    if (!this.autoPushEnabled) return;

    const channels = replyMemberId
      ? await this.resolveChannelsForMember(
          replyMemberId,
          NOTIFICATION_EVENTS.AGENT_REPLY,
        )
      : await this.resolveChannelsForTask(
          taskId as string,
          NOTIFICATION_EVENTS.AGENT_REPLY,
        );
    if (channels.length === 0) return;

    const msg: OutboundMessage = { kind: 'markdown', text };

    for (const ch of channels) {
      void this.dispatchToChannel(ch, msg).catch(() => {});
    }
  }

  /**
   * Core join-table routing:
   * 1) Find task's team
   * 2) TeamNotificationChannel.findMany where teamId
   * 3) notificationChannel where id IN ids && enabled && config.events includes eventType
   */
  private async resolveChannelsForTask(
    taskId: string,
    eventType: string,
  ): Promise<any[]> {
    // Find task's team
    let teamId: string | null = null;
    try {
      const task = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      teamId = task?.teamId ?? null;
    } catch (err) {
      void err;
      return [];
    }
    if (!teamId) return [];

    return this.resolveChannelsForTeam(teamId, eventType);
  }

  private async resolveChannelsForTeam(
    teamId: string,
    eventType: string,
  ): Promise<any[]> {
    let links: Array<{ notificationChannelId: string }> = [];
    try {
      links = await (this.prisma as any).teamNotificationChannel.findMany({
        where: { teamId },
        select: { notificationChannelId: true },
      });
    } catch (err) {
      void err;
      return [];
    }
    if (!links || links.length === 0) return [];
    const ids = links.map((l) => l.notificationChannelId).filter(Boolean);
    if (ids.length === 0) return [];

    let channels: any[];
    try {
      channels = await (this.prisma as any).notificationChannel.findMany({
        where: { id: { in: ids }, enabled: true },
      });
    } catch (err) {
      void err;
      return [];
    }

    return channels.filter((ch) => {
      if (!ch.enabled) return false;
      if (!this.hasEvent(ch.config, eventType)) return false;
      return true;
    });
  }

  private hasEvent(config: unknown, event: string): boolean {
    const events = (config as Record<string, unknown> | null)?.['events'];
    if (!Array.isArray(events)) return false;
    return events.includes(event);
  }

  /**
   * P5：成员维度的通知解析（Q26：仅 channel_send / question/reply 走成员渠道，
   * 不接任务状态类事件）。停用成员 → 空集（绑定保留但过滤）。
   */
  private async resolveChannelsForMember(
    memberId: string,
    eventType: string,
  ): Promise<any[]> {
    try {
      const member = await (this.prisma as any).member.findUnique({
        where: { id: memberId },
        select: { status: true },
      });
      if (!member || member.status !== 'active') return [];
      const channels = await this.boundChannelsOfMember(memberId);
      return channels.filter(
        (ch) => ch.enabled && this.hasEvent(ch.config, eventType),
      );
    } catch (err) {
      void err;
      return [];
    }
  }

  private async resolveTaskTitle(taskId: string): Promise<string | null> {
    try {
      const task = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { title: true },
      });
      return task?.title ?? null;
    } catch (err) {
      void err;
      return null;
    }
  }

  /**
   * MCP channel_send 兼容：按团队绑定的通知渠道 id/name 定向发送（供 PlatformMcpService 调用）。
   * 在任务所属团队的 TeamNotificationChannel 绑定范围内查找匹配 id 或 name 的可用渠道，命中后经 dispatchToChannel 发送。
   *
   * 作用域：渠道绑定是**团队级**概念，故 `opts.teamId` 显式给出时直接用（团队会话
   * 无任务时的路径）；缺省才由 taskId 反查团队。
   *
   * 失败条件**分开表达**（缺陷 2）：未绑定任何渠道 → NotificationChannelNotBoundError；
   * 渠道名不存在 → NotificationChannelNotFoundError（两者都带该团队的可用渠道清单）。
   */
  async sendToChannelByIdOrName(
    taskId: string | null,
    target: string,
    message: string | OutboundMessage,
    opts?: { teamId?: string | null; memberId?: string | null },
  ): Promise<void> {
    // 兼容旧调用（纯文本 = markdown）；新调用可传完整的 OutboundMessage
    // （markdown_v2 / image / news / file / voice / template_card）。
    const msg: OutboundMessage =
      typeof message === 'string'
        ? { kind: 'markdown', text: message }
        : message;
    // P5（D16/Q26）：成员全局会话下 channel_send 优先按成员绑定解析；
    // 成员已停用 → 直接拒绝（停用成员保留绑定但不参与解析）。
    if (opts?.memberId) {
      const member = await (this.prisma as any).member.findUnique({
        where: { id: opts.memberId },
        select: { id: true, status: true },
      });
      if (!member || member.status !== 'active') {
        throw new Error(`成员 ${opts.memberId} 不存在或已停用`);
      }
      const memberChannels = await this.boundChannelsOfMember(opts.memberId);
      // ⚠️ 成员**没有任何绑定**时回退团队绑定：团队会话同样带 memberId，
      // 在此直接抛「未绑定」会让团队级渠道（团队「通知渠道」页绑定的 webhook）
      // 永远不可用，且错误把成员 id 当团队 id 打印，指向完全错误的排查方向。
      // 成员有绑定则保持成员优先（P5/D16/Q26 语义）。
      if (memberChannels.length > 0) {
        const memberAvailable = memberChannels
          .filter((c) => c.enabled)
          .map((c) => `${c.id}(${c.name})`);
        const memberCh = memberChannels.find(
          (c) => c.id === target || c.name === target,
        );
        if (!memberCh) {
          throw new NotificationChannelNotFoundError(
            opts.memberId,
            target,
            memberAvailable,
          );
        }
        if (!memberCh.enabled) throw new Error(`渠道 ${target} 已停用`);
        await this.dispatchToChannel(memberCh, msg);
        return;
      }
    }

    const teamId = opts?.teamId ?? (await this.teamIdOfTask(taskId));
    if (!teamId) throw new Error(`任务 ${taskId} 未关联团队`);

    const channels = await this.boundChannelsOfTeam(teamId);
    const available = channels
      .filter((c) => c.enabled)
      .map((c) => `${c.id}(${c.name})`);
    if (channels.length === 0) {
      throw new NotificationChannelNotBoundError(teamId, available);
    }
    const ch = channels.find((c) => c.id === target || c.name === target);
    if (!ch) {
      throw new NotificationChannelNotFoundError(teamId, target, available);
    }
    if (!ch.enabled) throw new Error(`渠道 ${target} 已停用`);
    await this.dispatchToChannel(ch, msg);
  }

  /** 任务 → 团队（null = 任务不存在或未关联团队）。 */
  private async teamIdOfTask(taskId: string | null): Promise<string | null> {
    if (!taskId) return null;
    try {
      const task = await (this.prisma as any).task.findUnique({
        where: { id: taskId },
        select: { teamId: true },
      });
      return task?.teamId ?? null;
    } catch (err) {
      void err;
      return null;
    }
  }

  /** 成员已绑定的通知渠道（含停用行；停用成员在调用方直接拒绝）。 */
  private async boundChannelsOfMember(memberId: string): Promise<any[]> {
    const links: Array<{ notificationChannelId: string }> = await (
      this.prisma as any
    ).memberNotificationChannel.findMany({
      where: { memberId },
      select: { notificationChannelId: true },
    });
    const ids = (links ?? [])
      .map((l) => l.notificationChannelId)
      .filter(Boolean);
    if (ids.length === 0) return [];
    return await (this.prisma as any).notificationChannel.findMany({
      where: { id: { in: ids } },
    });
  }

  /** 团队已绑定的通知渠道（含停用行——停用与不存在要分开报错）。 */
  private async boundChannelsOfTeam(teamId: string): Promise<any[]> {
    const links: Array<{ notificationChannelId: string }> = await (
      this.prisma as any
    ).teamNotificationChannel.findMany({
      where: { teamId },
      select: { notificationChannelId: true },
    });
    const ids = (links ?? [])
      .map((l) => l.notificationChannelId)
      .filter(Boolean);
    if (ids.length === 0) return [];
    return await (this.prisma as any).notificationChannel.findMany({
      where: { id: { in: ids } },
    });
  }

  /**
   * per-channel 串行队列：同一渠道内消息按提交顺序串行发送，避免乱序。
   * 每次发送单条 delivery 记录（pending → ok/failed）。
   *
   * ⚠️ 队列链本身永不 reject（一条失败不能阻断同渠道后续消息），但**本次调用的
   * 失败必须抛给 await 方**：否则 channel_send 对 agent 永远回「已发送」，
   * 企微的 42045/301017 之类的拒绝只留在 server 日志里（2026-12-07 实测踩到）。
   */
  async dispatchToChannel(channel: any, msg: OutboundMessage): Promise<void> {
    const prev = this.queues.get(channel.id) ?? Promise.resolve();
    let failure: unknown;
    let failed = false;
    const next = prev
      .catch(() => {})
      .then(async () => {
        let deliveryId: string | null = null;
        try {
          const logRes = await this.delivery.log(
            DELIVERY_DIRECTIONS.outbound,
            msg.kind,
            'pending',
            { channelId: channel.id, payload: msg as unknown },
          );
          deliveryId = (logRes as { id: string })?.id ?? null;

          const adapter = this.registry.get(channel.type);
          if (!adapter) {
            throw new Error(`adapter not found for type ${channel.type}`);
          }
          const resolved: NotificationChannelResolved = {
            id: channel.id,
            type: channel.type,
            config: (channel.config as Record<string, any>) ?? {},
            secrets: (channel.secrets as Record<string, any>) ?? {},
            enabled: channel.enabled ?? true,
          };
          const res = await adapter.sendOutbound(resolved, msg);
          if (deliveryId) {
            try {
              await this.delivery.finish(
                deliveryId,
                DELIVERY_STATUS.ok,
                null,
                msg as unknown,
                res as unknown,
              );
            } catch {}
          }
        } catch (e) {
          failed = true;
          failure = e;
          const errMsg = (e as Error).message ?? String(e);
          this.logger.error(
            `dispatchToChannel failed channel=${channel.id}: ${errMsg}`,
          );
          try {
            if (deliveryId) {
              await this.delivery.finish(
                deliveryId,
                DELIVERY_STATUS.failed,
                errMsg,
                msg as unknown,
                null,
              );
            } else {
              await this.delivery.log(
                DELIVERY_DIRECTIONS.outbound,
                msg.kind,
                DELIVERY_STATUS.failed,
                {
                  channelId: channel.id,
                  error: errMsg,
                  payload: msg as unknown,
                },
              );
            }
          } catch {}
        }
      });

    this.queues.set(channel.id, next);
    await next;
    if (failed) throw failure;
  }
}
