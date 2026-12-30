import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import {
  normalizePage,
  normalizePageSize,
  pageToSkipTake,
  paginated,
} from '../common/pagination';
import { getTenantContext } from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationRegistryService } from '../notifications/notification-registry.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import {
  DELIVERY_DIRECTIONS,
  DELIVERY_STATUS,
} from '../notifications/notification.constants';
import {
  EVENT_BUS_ERRORS,
  EVENT_DELIVERY_ID_PREFIX,
  EVENT_DELIVERY_STATUS,
  PLATFORM_EVENT_ID_PREFIX,
  PLATFORM_EVENT_STATUS,
} from './event-bus.constants';

export interface PublishPlatformEventInput {
  workspaceId?: string;
  teamId?: string | null;
  taskId?: string | null;
  type: string;
  source: string;
  payload: Record<string, unknown>;
  dedupKey?: string | null;
  occurredAt?: Date;
  /** Best-effort: swallow publish errors and return null. */
  bestEffort?: boolean;
}

export interface ListPlatformEventsQuery {
  page?: number;
  pageSize?: number;
  type?: string;
  taskId?: string;
  teamId?: string;
}

export interface ListEventDeliveriesQuery {
  page?: number;
  pageSize?: number;
  status?: string;
  eventId?: string;
  channelId?: string;
}

@Injectable()
export class EventBusService implements OnModuleInit {
  private readonly logger = new Logger(EventBusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly auditLogs: AuditLogsService,
    private readonly registry: NotificationRegistryService,
    private readonly notificationDelivery: NotificationDeliveryService,
  ) {}

  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(
      (this.prisma as any).platformEvent,
      PLATFORM_EVENT_ID_PREFIX,
      this.idGen,
    );
    await resyncIdPrefix(
      (this.prisma as any).eventDelivery,
      EVENT_DELIVERY_ID_PREFIX,
      this.idGen,
    );
  }

  private resolveWorkspaceId(workspaceId?: string): string {
    return (
      workspaceId?.trim() ||
      getTenantContext()?.workspaceId ||
      TENANT_WORKSPACE_ID.DEFAULT
    );
  }

  /** Publish a platform event to the outbox. Returns null only when bestEffort and write fails. */
  async publish(input: PublishPlatformEventInput): Promise<any | null> {
    try {
      const id = await this.idGen.nextId(PLATFORM_EVENT_ID_PREFIX);
      const row = await (this.prisma as any).platformEvent.create({
        data: {
          id,
          workspaceId: this.resolveWorkspaceId(input.workspaceId),
          teamId: input.teamId ?? null,
          taskId: input.taskId ?? null,
          type: input.type,
          source: input.source,
          payload: (input.payload ?? {}) as Prisma.InputJsonValue,
          dedupKey: input.dedupKey ?? null,
          status: PLATFORM_EVENT_STATUS.recorded,
          occurredAt: input.occurredAt ?? new Date(),
        },
      });
      return row;
    } catch (err) {
      if (input.bestEffort) {
        this.logger.warn(
          `publish platform event failed (bestEffort): ${(err as Error).message}`,
        );
        return null;
      }
      throw err;
    }
  }

  async listEvents(query: ListPlatformEventsQuery) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where: Record<string, unknown> = {};
    if (query.type) where.type = query.type;
    if (query.taskId) where.taskId = query.taskId;
    if (query.teamId) where.teamId = query.teamId;
    const [items, total] = await Promise.all([
      (this.prisma as any).platformEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...pageToSkipTake(page, pageSize),
      }),
      (this.prisma as any).platformEvent.count({ where }),
    ]);
    return paginated(items, total, page, pageSize);
  }

  async listDeliveries(query: ListEventDeliveriesQuery) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where: Record<string, unknown> = {};
    if (query.status) where.status = query.status;
    if (query.eventId) where.eventId = query.eventId;
    if (query.channelId) where.channelId = query.channelId;
    const [items, total] = await Promise.all([
      (this.prisma as any).eventDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          event: {
            select: { id: true, type: true, taskId: true, teamId: true },
          },
          channel: { select: { id: true, name: true, type: true } },
        },
        ...pageToSkipTake(page, pageSize),
      }),
      (this.prisma as any).eventDelivery.count({ where }),
    ]);
    return paginated(items, total, page, pageSize);
  }

  /**
   * Manual replay: re-dispatch one existing delivery to the same channel.
   * Creates a NEW EventDelivery attempt row and records the result.
   * This does NOT affect existing notification auto-push/manual channel_send paths.
   */
  async replayDelivery(deliveryId: string, actorUserId: string) {
    const source = await (this.prisma as any).eventDelivery.findUnique({
      where: { id: deliveryId },
      include: { event: true, channel: true },
    });
    if (!source) {
      throw new NotFoundException({
        code: EVENT_BUS_ERRORS.DELIVERY_NOT_FOUND,
        message: `delivery ${deliveryId} not found`,
      });
    }
    if (!source.channel) {
      throw new NotFoundException({
        code: EVENT_BUS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${source.channelId} not found`,
      });
    }

    const id = await this.idGen.nextId(EVENT_DELIVERY_ID_PREFIX);
    const attempt = (source.attempt ?? 0) + 1;
    const row = await (this.prisma as any).eventDelivery.create({
      data: {
        id,
        eventId: source.eventId,
        channelId: source.channelId,
        attempt,
        status: EVENT_DELIVERY_STATUS.pending,
        replayedFromId: source.id,
      },
    });

    // Best-effort actual dispatch using the notification adapter directly.
    const msg = this.buildOutboundMessage(source.event);
    let status: string = EVENT_DELIVERY_STATUS.ok;
    let lastError: string | null = null;
    let responseCode: number | null = null;
    try {
      const adapter = this.registry.get(source.channel.type);
      if (!adapter) {
        throw new Error(`adapter not found for type ${source.channel.type}`);
      }
      const resolved = {
        id: source.channel.id,
        type: source.channel.type,
        config: (source.channel.config as Record<string, any>) ?? {},
        secrets: (source.channel.secrets as Record<string, any>) ?? {},
        enabled: source.channel.enabled ?? true,
      };
      const res: any = await adapter.sendOutbound(resolved as any, msg as any);
      responseCode =
        typeof res?.statusCode === 'number'
          ? res.statusCode
          : typeof res?.code === 'number'
            ? res.code
            : null;
      // also log into legacy notification_deliveries for visibility
      try {
        await this.notificationDelivery.log(
          DELIVERY_DIRECTIONS.outbound,
          (msg as any).kind ?? 'markdown',
          DELIVERY_STATUS.ok,
          {
            channelId: source.channelId,
            payload: {
              replay: true,
              eventId: source.eventId,
              deliveryId: row.id,
              message: msg,
            },
            meta: { replayedFromId: source.id },
          },
        );
      } catch (logErr) {
        this.logger.warn(
          `replay legacy delivery log failed: ${(logErr as Error).message}`,
        );
      }
    } catch (err) {
      status = EVENT_DELIVERY_STATUS.failed;
      lastError = (err as Error).message ?? String(err);
      try {
        await this.notificationDelivery.log(
          DELIVERY_DIRECTIONS.outbound,
          (msg as any).kind ?? 'markdown',
          DELIVERY_STATUS.failed,
          {
            channelId: source.channelId,
            error: lastError,
            payload: {
              replay: true,
              eventId: source.eventId,
              deliveryId: row.id,
              message: msg,
            },
            meta: { replayedFromId: source.id },
          },
        );
      } catch (logErr) {
        this.logger.warn(
          `replay legacy delivery log failed: ${(logErr as Error).message}`,
        );
      }
    }

    const updated = await (this.prisma as any).eventDelivery.update({
      where: { id: row.id },
      data: { status, lastError, responseCode },
    });

    await this.auditLogs.recordBestEffort?.({
      actorType: 'user',
      actorId: actorUserId,
      action: 'event_bus.delivery.replay',
      category: 'system',
      severity: status === EVENT_DELIVERY_STATUS.ok ? 'info' : 'warn',
      target: `event_delivery:${source.id}`,
      summary: `Replay delivery ${source.id} -> ${updated.id} (${status})`,
      metadata: {
        sourceDeliveryId: source.id,
        newDeliveryId: updated.id,
        eventId: source.eventId,
        channelId: source.channelId,
        status,
        error: lastError,
      },
    });

    return updated;
  }

  /**
   * Build an outbound message from an event payload. Kept minimal and safe.
   * Manual replay only; no automatic retry worker.
   */
  private buildOutboundMessage(event: any): {
    kind: 'markdown';
    text: string;
  } {
    const payload = (event?.payload ?? {}) as Record<string, any>;
    const text =
      typeof payload.text === 'string' && payload.text.trim().length > 0
        ? payload.text
        : `[event replay] type=${event?.type ?? 'unknown'} eventId=${event?.id ?? '-'} taskId=${event?.taskId ?? '-'}`;
    return { kind: 'markdown', text };
  }

  /** Helper for dispatcher: record a delivery row for an outbox event (no send). */
  async createDeliveryRecord(input: {
    eventId: string;
    channelId: string;
    status: string;
    attempt?: number;
    lastError?: string | null;
    responseCode?: number | null;
    replayedFromId?: string | null;
  }) {
    const id = await this.idGen.nextId(EVENT_DELIVERY_ID_PREFIX);
    return (this.prisma as any).eventDelivery.create({
      data: {
        id,
        eventId: input.eventId,
        channelId: input.channelId,
        attempt: input.attempt ?? 0,
        status: input.status,
        lastError: input.lastError ?? null,
        responseCode: input.responseCode ?? null,
        replayedFromId: input.replayedFromId ?? null,
      },
    });
  }
}
