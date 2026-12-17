import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AdminGuard } from '../users/admin.guard';
import { AuditLogsController } from './audit-logs.controller';
import { AuditLogsService } from './audit-logs.service';

/**
 * 平台审计日志模块（通用留痕中心）。
 * - PrismaService 全局提供；IdGeneratorService 由 RealtimeModule 导出（aud_ 前缀续号）。
 * - 导出 AuditLogsService 供 WorkersModule（worker 错误审计事件）与 ChatModule
 *   （看门狗审计）写入，后续用户操作模块直接注入即可。
 */
@Module({
  imports: [RealtimeModule],
  controllers: [AuditLogsController],
  providers: [AuditLogsService, AdminGuard],
  exports: [AuditLogsService],
})
export class AuditLogsModule {}
