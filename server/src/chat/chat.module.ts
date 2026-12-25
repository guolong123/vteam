import { Module } from '@nestjs/common';
import { ArtifactsModule } from '../artifacts/artifacts.module';
import { PermissionGuard } from '../common/guards/permission.guard';
import { ExecutionPoliciesModule } from '../execution-policies/execution-policies.module';
import { PlatformConfigModule } from '../platform-config/platform-config.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { TimersModule } from '../timers/timers.module';
import { WorkersModule } from '../workers/workers.module';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { GlobalNotifyModule } from '../global-notify/global-notify.module';
import { ChatController } from './chat.controller';
import { HooksController } from './hooks.controller';
import { ChatService } from './chat.service';
import { MessageDispatcher } from './message-dispatcher';
import { MessageReceiptsService } from './message-receipts.service';
import { ExternalQuestionLedgerService } from './external-question-ledger.service';
import { ExternalQuestionNudgeHandler } from './external-question-nudge.handler';
import { ReceiptNudgeHandler } from './receipt-nudge.handler';
import { HookService } from '../triggers/hook.service';
import { HookFailureListener } from '../triggers/hook-failure.listener';
import { WorkerDispatcher } from './worker-dispatcher';

/**
 * 群聊模块（09 篇 §3.5 Chat；10 篇 消息/频道/触发机制）。
 *
 * - PrismaService 由全局 PrismaModule 提供；
 * - RealtimeService + IdGeneratorService 由 RealtimeModule 导出（共享同一 id 生成器实例，
 *   保证 'm'/'c' 前缀跨模块计数一致，ChatService.onModuleInit 重启续号）；
 * - MessageDispatcher 抽象由 WorkerDispatcher 实现（Phase 4 真实分派：定位/分配 worker →
 *   doclib 上下文注入 → WorkerClient 下发 → 自持轮询/ingress 回流落库 + 广播，18 篇 §8.3）；
 *   WORKER_MOCK_FALLBACK 开关语义仅存于注释（F2 MINOR：本类不实现该开关）。
 * - imports：WorkersModule（WorkersService/WorkerClient/SessionLifecycleService）、
 *   ArtifactsModule（ArtifactsService.onArtifactSubmitted 产出物归档）——均已有 exports。
 * - PermissionGuard（CONF-02 方案②补齐矩阵守卫）：端点叠加 chats.view/create/edit/delete，
 *   频道成员校验在 service 层（channel → taskId → teamId → teamUserMember）。
 * - WorkerDispatcher 以类 token 注册并导出（FR-13：platform-mcp 模块注入调用
 *   dispatchAgentMention），MessageDispatcher 抽象经 useExisting 复用同一实例——
 *   单一 WorkerDispatcher 实例（T9 接线/看门狗仅一份），两个 token 指向它。
 * - ExecutionPoliciesModule（vteam-role-behavior-abstraction Todo 11）：WorkerDispatcher
 *   经 ExecutionPolicyService 解析目标策略的 correction 渲染【职责边界】。该模块只依赖
 *   RealtimeModule，不反向依赖 ChatModule，无循环依赖。
 */
@Module({
  imports: [
    RealtimeModule,
    WorkersModule,
    ArtifactsModule,
    TimersModule,
    ExecutionPoliciesModule,
    PlatformConfigModule,
    AuditLogsModule,
    GlobalNotifyModule,
  ],
  controllers: [ChatController, HooksController],
  providers: [
    ChatService,
    MessageReceiptsService,
    ExternalQuestionLedgerService,
    ExternalQuestionNudgeHandler,
    ReceiptNudgeHandler,
    HookService,
    HookFailureListener,
    PermissionGuard,
    WorkerDispatcher,
    { provide: MessageDispatcher, useExisting: WorkerDispatcher },
  ],
  exports: [
    ChatService,
    MessageReceiptsService,
    ExternalQuestionLedgerService,
    WorkerDispatcher,
    HookService,
    GlobalNotifyModule,
  ],
})
export class ChatModule {}
