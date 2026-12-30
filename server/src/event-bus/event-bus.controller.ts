import {
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from '../users/admin.guard';
import { EventBusService } from './event-bus.service';

@ApiTags('event-bus')
@ApiBearerAuth()
@Controller('event-bus')
@UseGuards(AdminGuard)
export class EventBusController {
  constructor(private readonly eventBus: EventBusService) {}

  @Get('events')
  @ApiOperation({ summary: '平台事件 outbox 列表（管理员）' })
  listEvents(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('type') type?: string,
    @Query('taskId') taskId?: string,
    @Query('teamId') teamId?: string,
  ) {
    return this.eventBus.listEvents({
      page: page ? parseInt(page, 10) : undefined,
      pageSize: pageSize ? parseInt(pageSize, 10) : undefined,
      type,
      taskId,
      teamId,
    });
  }

  @Get('deliveries')
  @ApiOperation({ summary: '事件投递记录列表（管理员）' })
  listDeliveries(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('eventId') eventId?: string,
    @Query('channelId') channelId?: string,
  ) {
    return this.eventBus.listDeliveries({
      page: page ? parseInt(page, 10) : undefined,
      pageSize: pageSize ? parseInt(pageSize, 10) : undefined,
      status,
      eventId,
      channelId,
    });
  }

  @Post('deliveries/:id/replay')
  @ApiOperation({ summary: '手动重放单条投递（管理员）' })
  replay(@Param('id') id: string, @Req() req: any) {
    const actorUserId = req?.user?.id ?? 'admin';
    return this.eventBus.replayDelivery(id, actorUserId);
  }
}
