import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'crypto';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { AgentsModule } from './agents/agents.module';
import { AgentRolesModule } from './agent-roles/agent-roles.module';
import { TasksModule } from './tasks/tasks.module';
import { ChatModule } from './chat/chat.module';
import { ArtifactsModule } from './artifacts/artifacts.module';
import { RealtimeModule } from './realtime/realtime.module';
import { HealthModule } from './health/health.module';
import { WorkersModule } from './workers/workers.module';
import { MetricsModule } from './metrics/metrics.module';
import { SkillsModule } from './skills/skills.module';
import { ToolsModule } from './tools/tools.module';
import { PluginsModule } from './plugins/plugins.module';
import { UploadsModule } from './uploads/uploads.module';
import { McpServersModule } from './mcp-servers/mcp-servers.module';
import { McpCredentialsModule } from './mcp-credentials/mcp-credentials.module';
import { McpProxyModule } from './mcp-proxy/mcp-proxy.module';
import { ModelsModule } from './models/models.module';
import { GitReposModule } from './git-repos/git-repos.module';
import { PlatformMcpModule } from './platform-mcp/platform-mcp.module';
import { QuestionsModule } from './questions/questions.module';
import { IssuesModule } from './issues/issues.module';
import { DocsSiteModule } from './docs-site/docs-site.module';
import { ExecutionPoliciesModule } from './execution-policies/execution-policies.module';
import { SwaggerMcpModule } from './swagger-mcp/swagger-mcp.module';
import { MemoriesModule } from './memories/memories.module';
import { FeedbackModule } from './feedback/feedback.module';
import { AuditLogsModule } from './audit-logs/audit-logs.module';
import { PrismaModule } from './prisma/prisma.module';
import { MessageChannelsModule } from './message-channels/message-channels.module';
import { NotificationChannelsModule } from './notifications/notification-channels.module';
import { EventBusModule } from './event-bus/event-bus.module';
import { GlobalNotifyModule } from './global-notify/global-notify.module';
import { ConversationsModule } from './conversations/conversations.module';
import { MembersModule } from './members/members.module';
import { ExternalUsersModule } from './external-users/external-users.module';
import { TeamsModule } from './teams/teams.module';
import { TimersModule } from './timers/timers.module';
import { UsageModule } from './usage/usage.module';
import { StatsModule } from './stats/stats.module';
import { PlatformConfigModule } from './platform-config/platform-config.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { SearchModule } from './search/search.module';
import { MaintenanceModule } from './maintenance/maintenance.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // pino JSON 结构化日志（D6）：HTTP 中间件自动注册；NODE_ENV=test 静默，LOG_PRETTY=1 切 pino-pretty
    LoggerModule.forRoot({
      pinoHttp: {
        enabled: process.env.NODE_ENV !== 'test',
        level: process.env.LOG_LEVEL ?? 'info',
        transport:
          process.env.LOG_PRETTY === '1' && process.env.NODE_ENV !== 'test'
            ? { target: 'pino-pretty', options: { singleLine: true } }
            : undefined,
        redact: ['req.headers.authorization', 'req.headers.cookie'],
        genReqId: (req: any, res: any) => {
          const header = req.headers?.['x-request-id'];
          const existing =
            req.id ??
            (typeof header === 'string' && header.length > 0
              ? header
              : undefined);
          const id = existing || randomUUID();
          req.id = id;
          req.headers['x-request-id'] = id;
          res.setHeader('x-request-id', id);
          return id;
        },
        customProps: (req: any) => ({ requestId: req.id }),
      },
    }),
    PrismaModule,
    AuthModule,
    UsersModule,
    AgentsModule,
    MembersModule,
    ExternalUsersModule,
    ConversationsModule,
    AgentRolesModule,
    TasksModule,
    ChatModule,
    ArtifactsModule,
    RealtimeModule,
    HealthModule,
    WorkersModule,
    MetricsModule,
    SkillsModule,
    ToolsModule,
    PluginsModule,
    UploadsModule,
    McpServersModule,
    McpCredentialsModule,
    McpProxyModule,
    ModelsModule,
    GitReposModule,
    PlatformMcpModule,
    QuestionsModule,
    IssuesModule,
    DocsSiteModule,
    ExecutionPoliciesModule,
    SwaggerMcpModule,
    MemoriesModule,
    FeedbackModule,
    AuditLogsModule,
    MessageChannelsModule,
    NotificationChannelsModule,
    EventBusModule,
    GlobalNotifyModule,
    TeamsModule,
    TimersModule,
    UsageModule,
    StatsModule,
    PlatformConfigModule,
    WorkspacesModule,
    SearchModule,
    MaintenanceModule,
  ],
  controllers: [],
  providers: [],
})
export class AppModule {}
