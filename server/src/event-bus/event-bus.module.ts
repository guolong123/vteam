import { Module, forwardRef } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { AdminGuard } from '../users/admin.guard';
import { NotificationChannelsModule } from '../notifications/notification-channels.module';
import { EventBusController } from './event-bus.controller';
import { EventBusService } from './event-bus.service';

@Module({
  imports: [
    RealtimeModule,
    AuditLogsModule,
    forwardRef(() => NotificationChannelsModule),
  ],
  controllers: [EventBusController],
  providers: [EventBusService, AdminGuard],
  exports: [EventBusService],
})
export class EventBusModule {}
