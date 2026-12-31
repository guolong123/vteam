import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { isPlatformAdminByUserId } from '../users/admin-permission';
import { NotificationRegistryService } from './notification-registry.service';
import { NotificationDeliveryService } from './notification-delivery.service';
import { NotificationDispatcherService } from './notification-dispatcher.service';
import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_TYPES,
  INTEGRATIONS_ERRORS,
} from './notification.constants';
import { CreateNotificationChannelDto } from './dto/create-notification-channel.dto';
import { UpdateNotificationChannelDto } from './dto/update-notification-channel.dto';
import { maskChannel } from '../common/mask-secrets';

function validateNotificationConfig(
  type: string,
  config: Record<string, any> | null | undefined,
  isCreate: boolean,
): void {
  if (isCreate && (!config || typeof config !== 'object')) {
    throw new BadRequestException({
      code: 'BAD_REQUEST',
      message: 'config is required',
    });
  }
  if (!config) return;

  // events required
  const events = (config as any).events;
  if (events !== undefined) {
    if (!Array.isArray(events) || events.length === 0) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'config.events is required and must be non-empty array',
      });
    }
    const allowed = Object.values(NOTIFICATION_EVENTS) as string[];
    for (const ev of events) {
      if (!allowed.includes(ev)) {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: `invalid event ${ev}, allowed: ${allowed.join(', ')}`,
        });
      }
    }
  } else if (isCreate) {
    throw new BadRequestException({
      code: 'BAD_REQUEST',
      message: 'config.events is required',
    });
  }

  // targetUrl required for webhook type
  if (type === NOTIFICATION_TYPES.webhook) {
    const targetUrl = (config as any).targetUrl;
    if (isCreate) {
      if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: 'config.targetUrl is required for webhook type',
        });
      }
    } else {
      if (targetUrl !== undefined) {
        if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
          throw new BadRequestException({
            code: 'BAD_REQUEST',
            message: 'config.targetUrl is required for webhook type',
          });
        }
      }
    }
  }
}

@ApiTags('notification-channels')
@ApiBearerAuth()
@Controller('notification-channels')
export class NotificationChannelsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly registry: NotificationRegistryService,
    private readonly deliveries: NotificationDeliveryService,
    private readonly dispatcher: NotificationDispatcherService,
  ) {}

  private async isAdmin(user: AuthenticatedUser): Promise<boolean> {
    return isPlatformAdminByUserId(this.prisma, user.id);
  }

  private normalizeOwnerType(value: unknown): 'platform' | 'user' {
    if (value === 'platform' || value === 'user') return value;
    throw new BadRequestException({
      code: 'BAD_REQUEST',
      message: 'ownerType must be platform or user',
    });
  }

  private async assertOwnerUserExists(ownerUserId: string): Promise<void> {
    const user = await (this.prisma as any).user.findUnique({
      where: { id: ownerUserId },
      select: { id: true },
    });
    if (!user) {
      throw new BadRequestException({
        code: 'OWNER_USER_NOT_FOUND',
        message: 'owner user not found',
      });
    }
  }

  private async resolveOwnerUpdate(
    dto: Pick<UpdateNotificationChannelDto, 'ownerType' | 'ownerUserId'>,
    isAdmin: boolean,
  ): Promise<{ ownerType?: 'platform' | 'user'; ownerUserId?: string | null }> {
    const hasOwnerType = dto.ownerType !== undefined;
    const hasOwnerUserId = dto.ownerUserId !== undefined;
    if (!hasOwnerType && !hasOwnerUserId) return {};
    if (!isAdmin) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'only admin can change channel owner',
      });
    }

    const ownerType = hasOwnerType
      ? this.normalizeOwnerType(dto.ownerType)
      : undefined;
    if (ownerType === 'platform') {
      if (hasOwnerUserId && dto.ownerUserId != null && dto.ownerUserId !== '') {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: 'ownerUserId must be null when ownerType is platform',
        });
      }
      return { ownerType: 'platform', ownerUserId: null };
    }

    if (ownerType === 'user') {
      const ownerUserId =
        typeof dto.ownerUserId === 'string' ? dto.ownerUserId.trim() : '';
      if (!ownerUserId) {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: 'ownerUserId is required when ownerType is user',
        });
      }
      await this.assertOwnerUserExists(ownerUserId);
      return { ownerType: 'user', ownerUserId };
    }

    const ownerUserId =
      typeof dto.ownerUserId === 'string' ? dto.ownerUserId.trim() : '';
    if (!ownerUserId) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'ownerUserId is required when ownerType is user',
      });
    }
    await this.assertOwnerUserExists(ownerUserId);
    return { ownerType: 'user', ownerUserId };
  }

  private assertCanRead(
    channel: { ownerType?: string | null; ownerUserId?: string | null },
    user: AuthenticatedUser,
    isAdmin: boolean,
  ): void {
    if (isAdmin) return;
    if (channel.ownerType === 'platform') return;
    if (channel.ownerType === 'user' && channel.ownerUserId === user.id) return;
    throw new NotFoundException({
      code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
      message: 'channel not found',
    });
  }

  private assertCanManage(
    channel: { ownerType?: string | null; ownerUserId?: string | null },
    user: AuthenticatedUser,
    isAdmin: boolean,
  ): void {
    if (isAdmin) return;
    if (channel.ownerType === 'user' && channel.ownerUserId === user.id) return;
    throw new NotFoundException({
      code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
      message: 'channel not found',
    });
  }

  private ownerDisplayName(
    row: { ownerType?: string | null; ownerUserId?: string | null },
    userNameById: Map<string, string>,
  ): string | null {
    if (row.ownerType !== 'user') return null;
    const id = row.ownerUserId;
    if (!id) return null;
    return userNameById.get(id) ?? null;
  }

  private async attachOwnerNames<
    T extends { ownerType?: string | null; ownerUserId?: string | null },
  >(rows: T[]): Promise<Array<T & { ownerDisplayName: string | null }>> {
    const ids = [
      ...new Set(
        rows
          .filter((r) => r.ownerType === 'user' && r.ownerUserId)
          .map((r) => r.ownerUserId as string),
      ),
    ];
    const userNameById = new Map<string, string>();
    if (ids.length > 0) {
      const users = await (this.prisma as any).user.findMany({
        where: { id: { in: ids } },
        select: { id: true, displayName: true, username: true },
      });
      for (const u of users as Array<{
        id: string;
        displayName?: string | null;
        username?: string | null;
      }>) {
        userNameById.set(u.id, u.displayName || u.username || u.id);
      }
    }
    return rows.map((row) => ({
      ...row,
      ownerDisplayName: this.ownerDisplayName(row, userNameById),
    }));
  }

  private async attachOwnerName<
    T extends { ownerType?: string | null; ownerUserId?: string | null },
  >(row: T): Promise<T & { ownerDisplayName: string | null }> {
    const [enriched] = await this.attachOwnerNames([row]);
    return enriched;
  }
  /** GET /notification-channels — 列表（已登录可见，secrets 掩码） */
  @Get()
  @ApiOperation({ summary: '通知渠道列表（secrets 掩码）' })
  async list(@CurrentUser() user: AuthenticatedUser): Promise<any[]> {
    const isAdmin = await this.isAdmin(user);
    const rows = await (this.prisma as any).notificationChannel.findMany({
      where: isAdmin
        ? undefined
        : {
            OR: [
              { ownerType: 'platform' },
              { ownerType: 'user', ownerUserId: user.id },
            ],
          },
      orderBy: { createdAt: 'desc' },
    });
    const enriched = await this.attachOwnerNames(rows as any[]);
    return enriched.map(maskChannel);
  }

  /** GET /notification-channels/:id — 详情（掩码） */
  @Get(':id')
  @ApiOperation({ summary: '通知渠道详情（secrets 掩码）' })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const row = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!row) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanRead(row, user, await this.isAdmin(user));
    return maskChannel(await this.attachOwnerName(row));
  }

  /** POST /notification-channels — 创建（已登录用户可创建，默认归属个人） */
  @Post()
  @ApiOperation({ summary: '创建通知渠道（默认归属当前用户）' })
  async create(
    @Body() dto: CreateNotificationChannelDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    validateNotificationConfig(dto.type, dto.config as any, true);
    const id = await this.idGen.nextId('nc');
    const row = await (this.prisma as any).notificationChannel.create({
      data: {
        id,
        name: dto.name,
        type: dto.type,
        config: (dto.config ?? {}) as any,
        secrets: (dto.secrets ?? {}) as any,
        enabled: true,
        ownerType: 'user',
        ownerUserId: user.id,
      },
    });
    return maskChannel(await this.attachOwnerName(row));
  }

  /** PATCH /notification-channels/:id — 更新（合并） */
  @Patch(':id')
  @ApiOperation({
    summary: '更新通知渠道（所有者或管理员；config/secrets 浅合并）',
  })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateNotificationChannelDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    const isAdmin = await this.isAdmin(user);
    this.assertCanManage(existing, user, isAdmin);

    const ownerPatch = await this.resolveOwnerUpdate(dto, isAdmin);

    const newType = dto.type ?? existing.type;

    const newConfig =
      dto.config !== undefined
        ? {
            ...((existing.config as Record<string, any>) ?? {}),
            ...(dto.config as Record<string, any>),
          }
        : undefined;

    // Validate merged config if type or config changed
    const configToValidate =
      newConfig !== undefined
        ? newConfig
        : (existing.config as Record<string, any>);
    if (dto.type !== undefined || dto.config !== undefined) {
      const mergedType = newType;
      const mergedConfig =
        newConfig !== undefined ? newConfig : configToValidate;
      if (mergedType === NOTIFICATION_TYPES.webhook) {
        const targetUrl = (mergedConfig as any)?.targetUrl;
        if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
          throw new BadRequestException({
            code: 'BAD_REQUEST',
            message: 'config.targetUrl is required for webhook type',
          });
        }
      }
      if (dto.config !== undefined) {
        validateNotificationConfig(mergedType, mergedConfig as any, false);
        const events = (mergedConfig as any)?.events;
        if (!events || !Array.isArray(events) || events.length === 0) {
          throw new BadRequestException({
            code: 'BAD_REQUEST',
            message: 'config.events is required and must be non-empty array',
          });
        }
      }
    }

    const newSecrets =
      dto.secrets !== undefined
        ? {
            ...((existing.secrets as Record<string, any>) ?? {}),
            ...(dto.secrets as Record<string, any>),
          }
        : undefined;

    const data: Record<string, any> = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.type !== undefined) data.type = dto.type;
    if (newConfig !== undefined) data.config = newConfig;
    if (newSecrets !== undefined) data.secrets = newSecrets;
    if (ownerPatch.ownerType !== undefined) {
      data.ownerType = ownerPatch.ownerType;
      data.ownerUserId = ownerPatch.ownerUserId ?? null;
    }

    if (Object.keys(data).length === 0) {
      return maskChannel(await this.attachOwnerName(existing));
    }

    const updated = await (this.prisma as any).notificationChannel.update({
      where: { id },
      data,
    });
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** DELETE /notification-channels/:id — 删除 */
  @Delete(':id')
  @ApiOperation({ summary: '删除通知渠道（所有者或管理员）' })
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ deleted: boolean; id: string }> {
    const existing = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    await (this.prisma as any).notificationChannel.delete({ where: { id } });
    return { deleted: true, id };
  }

  /** POST /notification-channels/:id/enable — 启用 */
  @Post(':id/enable')
  @ApiOperation({ summary: '启用通知渠道（所有者或管理员）' })
  async enable(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    const updated = await (this.prisma as any).notificationChannel.update({
      where: { id },
      data: { enabled: true },
    });
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** POST /notification-channels/:id/disable — 停用 */
  @Post(':id/disable')
  @ApiOperation({ summary: '停用通知渠道（所有者或管理员）' })
  async disable(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    const updated = await (this.prisma as any).notificationChannel.update({
      where: { id },
      data: { enabled: false },
    });
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** GET /notification-channels/:id/deliveries — 投递日志游标分页 */
  @Get(':id/deliveries')
  @ApiOperation({ summary: '通知渠道投递日志（游标分页）' })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async listDeliveries(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<{ items: any[]; nextCursor: string | null }> {
    const channel = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
      select: { id: true, ownerType: true, ownerUserId: true },
    });
    if (!channel) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanRead(channel, user, await this.isAdmin(user));
    const parsedLimit = limit ? parseInt(limit, 10) : undefined;
    return this.deliveries.listByChannel(id, {
      cursor: cursor ?? null,
      limit: parsedLimit,
    });
  }

  /** POST /notification-channels/:id/test-send — 测试推送（所有者或管理员） */
  @Post(':id/test-send')
  @ApiOperation({
    summary: '测试推送（所有者或管理员，经 dispatcher）',
  })
  async testSend(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ ok: boolean }> {
    const channel = await (this.prisma as any).notificationChannel.findUnique({
      where: { id },
    });
    if (!channel) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(channel, user, await this.isAdmin(user));
    const adapter = this.registry.get(channel.type);
    if (!adapter) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_TYPE_INVALID,
        message: `adapter not found for type ${channel.type}`,
      });
    }
    const resolved = {
      id: channel.id,
      type: channel.type,
      name: channel.name,
      config: (channel.config as Record<string, any>) ?? {},
      secrets: (channel.secrets as Record<string, any>) ?? {},
      enabled: channel.enabled,
      lastStatus: channel.lastStatus ?? null,
      lastError: channel.lastError ?? null,
    };
    // Use adapter directly, log via delivery service similar to dispatcher
    const msg = {
      kind: 'markdown' as const,
      text: '[test] notification channel test',
    };
    try {
      // create pending delivery
      await this.dispatcher.dispatchToChannel(channel, msg);
    } catch (_err) {
      // Fallback to direct adapter if dispatcher fails
      try {
        await (adapter as any).sendOutbound(resolved, msg);
      } catch (err) {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: (err as Error).message ?? 'test-send failed',
        });
      }
    }
    return { ok: true };
  }
}
