import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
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
  EVENT_DELIVERY_BATCH_SIZE,
  EVENT_DELIVERY_ID_PREFIX,
  EVENT_DELIVERY_MAX_ATTEMPTS,
  EVENT_DELIVERY_RETRY_BACKOFF_MS,
  EVENT_DELIVERY_SCAN_INTERVAL_MS,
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
export class EventBusService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventBusService.name);
  private deliveryWorkerTimer: NodeJS.Timeout | null = null;
  private deliveryWorkerInFlight = false;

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
    this.deliveryWorkerTimer = setInterval(() => {
      void this.runDeliveryWorkerOnce().catch((err) => {
        this.logger.warn(
          `event delivery worker tick failed: ${(err as Error).message}`,
        );
      });
    }, EVENT_DELIVERY_SCAN_INTERVAL_MS);
    this.deliveryWorkerTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.deliveryWorkerTimer) {
      clearInterval(this.deliveryWorkerTimer);
      this.deliveryWorkerTimer = null;
    }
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
        nextRetryAt: null,
        replayedFromId: source.id,
      },
    });

    const updated = await this.dispatchDeliveryRow(
      { ...row, event: source.event, channel: source.channel },
      new Date(),
      { forceAttempt: attempt, manualReplay: true },
    );

    await this.auditLogs.recordBestEffort?.({
      actorType: 'user',
      actorId: actorUserId,
      action: 'event_bus.delivery.replay',
      category: 'system',
      severity: updated.status === EVENT_DELIVERY_STATUS.ok ? 'info' : 'warn',
      target: `event_delivery:${source.id}`,
      summary: `Replay delivery ${source.id} -> ${updated.id} (${updated.status})`,
      metadata: {
        sourceDeliveryId: source.id,
        newDeliveryId: updated.id,
        eventId: source.eventId,
        channelId: source.channelId,
        status: updated.status,
        error: updated.lastError ?? null,
      },
    });

    return updated;
  }

  /**
   * Scan due EventDelivery rows and dispatch them.
   * Public for tests; production uses the OnModuleInit interval.
   */
  async runDeliveryWorkerOnce(now = new Date()) {
    if (this.deliveryWorkerInFlight) {
      return { skipped: true, processed: 0, ok: 0, failed: 0, dead: 0 };
    }
    this.deliveryWorkerInFlight = true;
    try {
      const due = await (this.prisma as any).eventDelivery.findMany({
        where: {
          status: {
            in: [EVENT_DELIVERY_STATUS.pending, EVENT_DELIVERY_STATUS.retrying],
          },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        orderBy: { createdAt: 'asc' },
        take: EVENT_DELIVERY_BATCH_SIZE,
        include: { event: true, channel: true },
      });

      let ok = 0;
      let failed = 0;
      let dead = 0;
      for (const row of due) {
        try {
          const updated = await this.dispatchDeliveryRow(row, now);
          if (!updated || (updated as any).skipped) continue;
          if (updated.status === EVENT_DELIVERY_STATUS.ok) ok += 1;
          else if (updated.status === EVENT_DELIVERY_STATUS.dead) dead += 1;
          else failed += 1;
        } catch (err) {
          this.logger.warn(
            `event delivery worker row failed: delivery=${row?.id} ${(err as Error).message}`,
          );
        }
      }
      return { skipped: false, processed: due.length, ok, failed, dead };
    } finally {
      this.deliveryWorkerInFlight = false;
    }
  }

  private async claimDelivery(id: string, now: Date): Promise<boolean> {
    const res = await (this.prisma as any).eventDelivery.updateMany({
      where: {
        id,
        status: {
          in: [EVENT_DELIVERY_STATUS.pending, EVENT_DELIVERY_STATUS.retrying],
        },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      data: { nextRetryAt: new Date(now.getTime() + 5 * 60_000) },
    });
    return (res?.count ?? 0) > 0;
  }

  private getRetryBackoffMs(attempt: number): number {
    const idx = Math.max(
      0,
      Math.min(attempt - 1, EVENT_DELIVERY_RETRY_BACKOFF_MS.length - 1),
    );
    return EVENT_DELIVERY_RETRY_BACKOFF_MS[idx];
  }

  /**
   * Dispatch a single delivery row (already loaded with event+channel).
   * Uses an atomic claim to avoid duplicate sends across worker ticks/replay races.
   */
  private async dispatchDeliveryRow(
    row: any,
    now: Date,
    opts?: { forceAttempt?: number; manualReplay?: boolean },
  ): Promise<any> {
    const claimed = await this.claimDelivery(row.id, now);
    if (!claimed) return { skipped: true, id: row.id };

    const attempt =
      typeof opts?.forceAttempt === 'number'
        ? opts.forceAttempt
        : (row.attempt ?? 0) + 1;
    const msg = this.buildOutboundMessage(row.event);
    const result = await this.attemptSend(row, msg);

    await this.logLegacyDeliveryAttempt(row, msg, result, {
      replay: !!opts?.manualReplay,
      replayedFromId: row.replayedFromId ?? null,
    });

    if (result.ok) {
      return (this.prisma as any).eventDelivery.update({
        where: { id: row.id },
        data: {
          attempt,
          status: EVENT_DELIVERY_STATUS.ok,
          responseCode: result.responseCode,
          lastError: null,
          nextRetryAt: null,
        },
      });
    }

    const maxAttempts = EVENT_DELIVERY_MAX_ATTEMPTS;
    const dead = attempt >= maxAttempts;
    const nextRetryAt = dead
      ? null
      : new Date(now.getTime() + this.getRetryBackoffMs(attempt));
    const status = dead
      ? EVENT_DELIVERY_STATUS.dead
      : EVENT_DELIVERY_STATUS.retrying;

    return (this.prisma as any).eventDelivery.update({
      where: { id: row.id },
      data: {
        attempt,
        status,
        responseCode: result.responseCode,
        lastError: result.lastError,
        nextRetryAt,
      },
    });
  }

  private async attemptSend(
    row: any,
    msg: { kind: 'markdown'; text: string },
  ): Promise<{
    ok: boolean;
    responseCode: number | null;
    lastError: string | null;
  }> {
    try {
      if (!row.channel) {
        throw new Error(
          `channel ${row.channelId ?? 'unknown'} not found for delivery`,
        );
      }
      const adapter = this.registry.get(row.channel.type);
      if (!adapter) {
        throw new Error(`adapter not found for type ${row.channel.type}`);
      }
      const resolved = {
        id: row.channel.id,
        type: row.channel.type,
        config: (row.channel.config as Record<string, any>) ?? {},
        secrets: (row.channel.secrets as Record<string, any>) ?? {},
        enabled: row.channel.enabled ?? true,
      };
      const res: any = await adapter.sendOutbound(resolved as any, msg as any);
      const responseCode =
        typeof res?.statusCode === 'number'
          ? res.statusCode
          : typeof res?.code === 'number'
            ? res.code
            : null;
      return { ok: true, responseCode, lastError: null };
    } catch (err) {
      return {
        ok: false,
        responseCode: null,
        lastError: (err as Error).message ?? String(err),
      };
    }
  }

  private async logLegacyDeliveryAttempt(
    row: any,
    msg: { kind: 'markdown'; text: string },
    result: {
      ok: boolean;
      responseCode: number | null;
      lastError: string | null;
    },
    meta: { replay: boolean; replayedFromId: string | null },
  ): Promise<void> {
    try {
      await this.notificationDelivery.log(
        DELIVERY_DIRECTIONS.outbound,
        msg.kind ?? 'markdown',
        result.ok ? DELIVERY_STATUS.ok : DELIVERY_STATUS.failed,
        {
          channelId: row.channelId,
          error: result.lastError ?? undefined,
          payload: {
            replay: meta.replay,
            eventId: row.eventId,
            deliveryId: row.id,
            message: msg,
          },
          meta: {
            replayedFromId: meta.replayedFromId,
            responseCode: result.responseCode,
          },
        },
      );
    } catch (logErr) {
      this.logger.warn(
        `event delivery legacy log failed: ${(logErr as Error).message}`,
      );
    }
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
    nextRetryAt?: Date | null;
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
        nextRetryAt: input.nextRetryAt ?? null,
        replayedFromId: input.replayedFromId ?? null,
      },
    });
  }
}
