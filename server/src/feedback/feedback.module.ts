import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { AdminGuard } from '../users/admin.guard';
import { FeedbackController } from './feedback.controller';
import { FeedbackService } from './feedback.service';

/**
 * 平台反馈模块（platform-feedback：Agent 上报 + 管理员审核）。
 *
 * - PrismaService 由全局 PrismaModule 提供；IdGeneratorService 由 RealtimeModule
 *   导出（fb_ 前缀与全平台同源续号，对齐 memories/tools 模块注释模式）。
 * - AdminGuard 复用 users/admin.guard.ts（无状态：仅依赖全局 PrismaService），
 *   本模块注册为 provider 供管理端点守卫使用（对齐 memories 模块）。
 * - FeedbackService 同时导出给 PlatformMcpModule（feedback_report/feedback_list
 *   工具经其落库/检索）；FeedbackModule 仅依赖 RealtimeModule，无环
 *   （PlatformMcpModule 单向 import 本模块）。
 */
@Module({
  imports: [RealtimeModule],
  controllers: [FeedbackController],
  providers: [FeedbackService, AdminGuard],
  exports: [FeedbackService],
})
export class FeedbackModule {}
