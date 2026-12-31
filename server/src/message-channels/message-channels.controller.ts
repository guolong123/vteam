import {
  All,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { IdGeneratorService } from '../common/id-generator';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { isPlatformAdminByUserId } from '../users/admin-permission';
import { MessageRegistryService } from './message-registry.service';
import { MessageDeliveryService } from './message-delivery.service';
import { MessageInboundService } from './message-inbound.service';
import {
  INTEGRATIONS_ERRORS,
  MESSAGE_CHANNEL_TYPES,
} from './message-channel.constants';
import { CreateMessageChannelDto } from './dto/create-message-channel.dto';
import { UpdateMessageChannelDto } from './dto/update-message-channel.dto';
import { maskChannel } from '../common/mask-secrets';

function extractWecomBotId(
  secrets: Record<string, any> | null | undefined,
): string | undefined {
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
    return undefined;
  }
  const raw = secrets.botId ?? secrets.botID ?? secrets.bot_id;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
}

@ApiTags('message-channels')
@ApiBearerAuth()
@Controller('message-channels')
export class MessageChannelsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly registry: MessageRegistryService,
    private readonly deliveries: MessageDeliveryService,
    private readonly inboundService: MessageInboundService,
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
    dto: Pick<UpdateMessageChannelDto, 'ownerType' | 'ownerUserId'>,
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

    // ownerUserId provided without ownerType: treat as switching to user owner.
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
  /** GET /message-channels — 列表（已登录可见，secrets 掩码） */
  @Get()
  @ApiOperation({ summary: '消息渠道列表（secrets 掩码）' })
  async list(@CurrentUser() user: AuthenticatedUser): Promise<any[]> {
    const isAdmin = await this.isAdmin(user);
    const rows = await (this.prisma as any).messageChannel.findMany({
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

  /** GET /message-channels/:id — 详情（掩码） */
  @Get(':id')
  @ApiOperation({ summary: '消息渠道详情（secrets 掩码）' })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const row = await (this.prisma as any).messageChannel.findUnique({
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

  /**
   * wecom_aibot 独占校验：一个企微机器人只能有一条长连接，WeCom 服务端会把后连的那条
   * 直接踢下线（SDK 收 disconnected_event 后不再重连），表现为渠道永远停在 connecting，
   * 且旧 `clients.has()` skip 判据让它再也拉不起来 —— 生产 mc_2/mc_6 同 botId 事故。
   *
   * 仅当冲突方**已启用**时拒绝：冲突方处于停用态即放行，这正是「先停旧、再启新」的迁移路径。
   * 目标渠道自身将停用（enabled=false）时也放行 —— 停用永远不该被拦。
   */
  private async assertWecomBotIdAvailable(params: {
    channelId?: string;
    type?: string;
    secrets?: Record<string, any> | null;
    enabled: boolean;
  }): Promise<void> {
    if (!params.enabled) return;
    if (params.type !== MESSAGE_CHANNEL_TYPES.wecom_aibot) return;
    const botId = extractWecomBotId(params.secrets);
    if (!botId) return;
    const rows: any[] =
      (await (this.prisma as any).messageChannel.findMany({
        where: {
          type: MESSAGE_CHANNEL_TYPES.wecom_aibot,
          enabled: true,
          ...(params.channelId ? { id: { not: params.channelId } } : {}),
        },
        select: { id: true, name: true, enabled: true, secrets: true },
      })) ?? [];
    const conflict = rows.find(
      (r) =>
        r?.id !== params.channelId &&
        r?.enabled !== false &&
        extractWecomBotId(r?.secrets) === botId,
    );
    if (!conflict) return;
    throw new ConflictException({
      code: INTEGRATIONS_ERRORS.CHANNEL_BOTID_DUPLICATE,
      message:
        `botId ${botId} 已被消息渠道「${conflict.name ?? ''}」(${conflict.id}) 占用：` +
        `一个企微机器人只能有一条长连接，请先停用该渠道再启用新的`,
      conflictingChannelId: conflict.id,
      conflictingChannelName: conflict.name ?? null,
    });
  }

  /** POST /message-channels — 创建（已登录用户可创建，默认归属个人） */
  @Post()
  @ApiOperation({ summary: '创建消息渠道（默认归属当前用户）' })
  async create(
    @Body() dto: CreateMessageChannelDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    await this.assertWecomBotIdAvailable({
      type: dto.type,
      secrets: (dto.secrets ?? {}) as Record<string, any>,
      // create 恒定 enabled: true
      enabled: true,
    });
    const id = await this.idGen.nextId('mc');
    const row = await (this.prisma as any).messageChannel.create({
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
    // auto-start adapter for newly created channel (enabled=true by default)
    // mirrors POST :id/enable logic: try adapter.start + startEnabled, never throw to client
    try {
      const adapter: any = this.registry.get(row.type);
      if (adapter && typeof adapter.start === 'function') {
        await adapter.start(this.registry as any).catch(() => {});
      }
    } catch {}
    try {
      await this.registry.startEnabled().catch(() => {});
    } catch {}
    // re-fetch to surface lastStatus/lastError populated by adapter/host
    let fresh: any = row;
    try {
      const found = await (this.prisma as any).messageChannel.findUnique({
        where: { id },
      });
      if (found) fresh = found;
    } catch {}
    return maskChannel(await this.attachOwnerName(fresh));
  }

  /** PATCH /message-channels/:id — 更新（合并） */
  @Patch(':id')
  @ApiOperation({
    summary: '更新消息渠道（所有者或管理员；config/secrets 浅合并）',
  })
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateMessageChannelDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).messageChannel.findUnique({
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

    const newConfig =
      dto.config !== undefined
        ? {
            ...((existing.config as Record<string, any>) ?? {}),
            ...(dto.config as Record<string, any>),
          }
        : undefined;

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

    // 校验放在空改动早退之前：任何 update 都不得成为绕过 botId 独占校验的后门。
    // dto.secrets 缺省时用库里的旧值参与校验（浅合并语义与 newSecrets 一致）。
    await this.assertWecomBotIdAvailable({
      channelId: id,
      type: (dto.type ?? (existing.type as string)) as string,
      secrets:
        (newSecrets as Record<string, any> | undefined) ??
        (existing.secrets as Record<string, any> | null) ??
        {},
      enabled: existing.enabled !== false,
    });

    const updated = await (this.prisma as any).messageChannel.update({
      where: { id },
      data,
    });
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** DELETE /message-channels/:id — 删除（先 requestStop） */
  @Delete(':id')
  @ApiOperation({ summary: '删除消息渠道（所有者或管理员，先 requestStop）' })
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ deleted: boolean; id: string }> {
    const existing = await (this.prisma as any).messageChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    try {
      await this.registry.requestStop(id);
    } catch {}
    await (this.prisma as any).messageChannel.delete({ where: { id } });
    return { deleted: true, id };
  }

  /** POST /message-channels/:id/enable — 启用 */
  @Post(':id/enable')
  @ApiOperation({ summary: '启用消息渠道（所有者或管理员）' })
  async enable(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).messageChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    // enable 是 save 侧放行的「冲突方已停用」那一对唯一可能双双启用的收敛点，
    // 故此处复用同一 helper、传落库后的那一帧状态（恒 enabled:true）。
    await this.assertWecomBotIdAvailable({
      channelId: id,
      type: (existing.type as string) ?? undefined,
      secrets:
        (existing.secrets as Record<string, any> | null | undefined) ?? {},
      enabled: true,
    });
    const updated = await (this.prisma as any).messageChannel.update({
      where: { id },
      data: { enabled: true },
    });
    try {
      const adapter: any = this.registry.get(updated.type);
      if (adapter && typeof adapter.start === 'function') {
        await adapter.start(this.registry as any).catch(() => {});
      }
    } catch {}
    try {
      await this.registry.startEnabled().catch(() => {});
    } catch {}
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** POST /message-channels/:id/disable — 停用 */
  @Post(':id/disable')
  @ApiOperation({ summary: '停用消息渠道（所有者或管理员）' })
  async disable(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<any> {
    const existing = await (this.prisma as any).messageChannel.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(existing, user, await this.isAdmin(user));
    const updated = await (this.prisma as any).messageChannel.update({
      where: { id },
      data: { enabled: false },
    });
    try {
      await this.registry.requestStop(id);
    } catch {}
    return maskChannel(await this.attachOwnerName(updated));
  }

  /** GET /message-channels/:id/deliveries — 投递日志游标分页 */
  @Get(':id/deliveries')
  @ApiOperation({ summary: '消息渠道投递日志（游标分页）' })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async listDeliveries(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<{ items: any[]; nextCursor: string | null }> {
    const channel = await (this.prisma as any).messageChannel.findUnique({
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

  /** POST /message-channels/:id/test-send — 测试（所有者或管理员） */
  @Post(':id/test-send')
  @ApiOperation({
    summary: '测试消息渠道（所有者或管理员）',
  })
  async testSend(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ ok: boolean }> {
    const channel = await (this.prisma as any).messageChannel.findUnique({
      where: { id },
    });
    if (!channel) {
      throw new NotFoundException({
        code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
        message: `channel ${id} not found`,
      });
    }
    this.assertCanManage(channel, user, await this.isAdmin(user));
    // message channels are inbound-only; test-send is no-op but return ok for compatibility
    return { ok: true };
  }

  /**
   * 入站 webhook（Public）
   * POST /message-channels/:id/inbound — 验签→归一→submitInbound（fan-out via TaskMessageChannel）
   * GET → 405
   */
  @Public()
  @All(':id/inbound')
  async inbound(
    @Param('id') id: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    if (req.method === 'GET') {
      res.status(405).json({ error: 'Method Not Allowed' });
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Method Not Allowed' });
      return;
    }

    try {
      const channel = await this.registry.getChannel(id);
      if (!channel) {
        throw new NotFoundException({
          code: INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
          message: `channel ${id} not found`,
        });
      }

      if (!channel.enabled) {
        throw new NotFoundException({
          code: INTEGRATIONS_ERRORS.CHANNEL_DISABLED,
          message: 'channel disabled',
        });
      }

      const adapter = this.registry.get(channel.type);
      if (!adapter) {
        throw new NotFoundException({
          code: INTEGRATIONS_ERRORS.CHANNEL_TYPE_INVALID,
          message: `adapter not found for type ${channel.type}`,
        });
      }

      if (typeof adapter.verifyInbound === 'function') {
        await adapter.verifyInbound(req as any, channel);
      }

      // handshake support if adapter implements it
      if (typeof (adapter as any).handleHandshake === 'function') {
        const handled = await (adapter as any).handleHandshake(
          req as any,
          res as any,
          channel,
        );
        if (handled) return;
      }

      const commands = await adapter.normalizeInbound(req as any, channel);

      if (!commands || commands.length === 0) {
        throw new BadRequestException({
          code: 'BAD_REQUEST',
          message: 'empty commands after normalize',
        });
      }

      // 原始 HTTP 请求 body 随每条指令落进投递日志 meta：
      // 策略路径的 rawPayload 是解析后的 JSON，用户要看「请求的 body 原文」需另存 rawBody。
      // 旧 fieldMapping 路径此前完全没有原始数据，这是「监听采不到 body」的根因之一。
      const rawBodyText = Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString('utf8')
        : typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? {});
      for (const cmd of commands) {
        const c = cmd as { deliveryMeta?: Record<string, unknown> };
        c.deliveryMeta = {
          ...(c.deliveryMeta ?? {}),
          rawBody: rawBodyText.slice(0, 20_000),
        };
      }

      const { results } = await this.registry.submitInbound(
        channel.id,
        commands,
      );

      res.json({ ok: true, results });
      return;
    } catch (e) {
      if (e instanceof UnauthorizedException) {
        const body: any = (e.getResponse() as any) ?? {};
        res.status(401).json({
          code: body.code ?? INTEGRATIONS_ERRORS.SIGNATURE_INVALID,
          message: body.message ?? 'signature invalid',
        });
        return;
      }
      if (e instanceof NotFoundException) {
        const body: any = (e.getResponse() as any) ?? {};
        const status = e.getStatus();
        res.status(status).json({
          code: body.code ?? INTEGRATIONS_ERRORS.CHANNEL_NOT_FOUND,
          message: body.message ?? 'not found',
        });
        return;
      }
      if (e instanceof BadRequestException) {
        const body: any = (e.getResponse() as any) ?? {};
        res.status(400).json({
          code: body.code ?? 'BAD_REQUEST',
          message: body.message ?? 'bad request',
        });
        return;
      }
      const msg = (e as Error)?.message ?? String(e);
      const anyErr: any = e as any;
      const response: any = anyErr?.response ?? anyErr?.getResponse?.();
      if (response && typeof response === 'object' && response.code) {
        const status =
          typeof anyErr.getStatus === 'function' ? anyErr.getStatus() : 400;
        res.status(status).json(response);
        return;
      }
      res.status(400).json({ code: 'BAD_REQUEST', message: msg.slice(0, 512) });
      return;
    }
  }
}
