import { Module } from '@nestjs/common';
import { NotificationChannelsModule } from '../notifications/notification-channels.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { GlobalNotifyController } from './global-notify.controller';
import { GlobalNotifyService } from './global-notify.service';
import { GlobalNotifySchedulerService } from './global-notify.scheduler';

/**
 * 全局通知域（global-notify）：站内通知（@提及 / 群内 Agent 全部停止）+
 * 用户设置 + 用户级渠道绑定。导出 GlobalNotifyService 供 chat / platform-mcp
 * 消息落库链路 fire-and-forget 触发 mention 通知。
 */
@Module({
  imports: [RealtimeModule, NotificationChannelsModule],
  controllers: [GlobalNotifyController],
  providers: [GlobalNotifyService, GlobalNotifySchedulerService],
  exports: [GlobalNotifyService],
})
export class GlobalNotifyModule {}
