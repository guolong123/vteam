import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { GlobalNotifyService } from './global-notify.service';
import { MarkReadDto } from './dto/mark-read.dto';
import {
  BindNotificationChannelDto,
  ListNotificationsQueryDto,
  UpdateNotificationSettingsDto,
} from './dto/notification-settings.dto';

/**
 * 全局通知 REST API（global-notify 域）。
 *
 * 鉴权：全局 JwtAuthGuard 已拦截全部路由；本域全部为「当前用户自己的通知」操作，
 * 以 req.user.id 为作用域，无跨用户读写。外部渠道绑定操作要求该渠道存在
 * （渠道本身由「集成」页管理员维护）。
 */
@ApiTags('global-notify')
@Controller('global-notify')
export class GlobalNotifyController {
  constructor(private readonly service: GlobalNotifyService) {}

  private userId(req: Request): string {
    const id = (req.user as { id?: string } | undefined)?.id;
    if (!id) throw new BadRequestException('UNAUTHENTICATED');
    return id;
  }

  /* ------------------------------ 通知列表 ------------------------------ */

  @Get('notifications')
  @ApiOperation({
    summary: '当前用户通知列表（type/status 过滤 + unread 计数）',
  })
  list(@Req() req: Request, @Query() query: ListNotificationsQueryDto) {
    return this.service.list(this.userId(req), {
      type: query.type,
      status: query.status,
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Post('notifications/read-all')
  @ApiOperation({ summary: '全部标已读（body.ids 缺省 = 全部）' })
  async markAllRead(@Req() req: Request, @Body() dto: MarkReadDto) {
    const count = await this.service.markRead(this.userId(req), dto.ids);
    return { count };
  }

  @Post('notifications/clear-read')
  @ApiOperation({ summary: '清空已读通知' })
  async clearRead(@Req() req: Request) {
    const count = await this.service.clearRead(this.userId(req));
    return { count };
  }

  @Patch('notifications/:id/read')
  @ApiOperation({ summary: '单条标已读' })
  async markRead(@Req() req: Request, @Param('id') id: string) {
    const count = await this.service.markRead(this.userId(req), [id]);
    if (count === 0) throw new NotFoundException('NOTIFICATION_NOT_FOUND');
    return { count };
  }

  @Delete('notifications/:id')
  @ApiOperation({ summary: '删除单条通知' })
  async remove(@Req() req: Request, @Param('id') id: string) {
    const ok = await this.service.remove(this.userId(req), id);
    if (!ok) throw new NotFoundException('NOTIFICATION_NOT_FOUND');
    return { ok: true };
  }

  /* ------------------------------ 用户设置 ------------------------------ */

  @Get('settings')
  @ApiOperation({ summary: '当前用户通知设置（无行时按默认值创建）' })
  getSettings(@Req() req: Request) {
    return this.service.getSettings(this.userId(req));
  }

  @Patch('settings')
  @ApiOperation({ summary: '更新通知设置' })
  updateSettings(
    @Req() req: Request,
    @Body() dto: UpdateNotificationSettingsDto,
  ) {
    return this.service.updateSettings(this.userId(req), dto);
  }

  /* ------------------------------ 渠道绑定 ------------------------------ */

  @Get('channel-bindings')
  @ApiOperation({ summary: '当前用户已绑通知渠道列表' })
  listBindings(@Req() req: Request) {
    return this.service.listChannelBindings(this.userId(req));
  }

  @Post('channel-bindings')
  @ApiOperation({ summary: '绑定通知渠道（已绑定则更新事件订阅）' })
  async bindChannel(
    @Req() req: Request,
    @Body() dto: BindNotificationChannelDto,
  ) {
    try {
      return await this.service.bindChannel(this.userId(req), dto);
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'NOTIFICATION_CHANNEL_NOT_FOUND') {
        throw new NotFoundException('NOTIFICATION_CHANNEL_NOT_FOUND');
      }
      throw err;
    }
  }

  @Delete('channel-bindings/:channelId')
  @ApiOperation({ summary: '解绑通知渠道' })
  async unbindChannel(
    @Req() req: Request,
    @Param('channelId') channelId: string,
  ) {
    const ok = await this.service.unbindChannel(this.userId(req), channelId);
    if (!ok) throw new NotFoundException('BINDING_NOT_FOUND');
    return { ok: true };
  }

  @Post('channel-bindings/:channelId/test')
  @ApiOperation({ summary: '向已绑定渠道发送测试消息' })
  async testChannel(
    @Req() req: Request,
    @Param('channelId') channelId: string,
  ) {
    try {
      return await this.service.testChannel(this.userId(req), channelId);
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === 'BINDING_NOT_FOUND') {
        throw new NotFoundException('BINDING_NOT_FOUND');
      }
      if (
        code === 'NOTIFICATION_CHANNEL_NOT_FOUND' ||
        code === 'ADAPTER_NOT_FOUND'
      ) {
        throw new BadRequestException(code);
      }
      throw err;
    }
  }
}
