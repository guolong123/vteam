import { Module } from '@nestjs/common';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { RealtimeModule } from '../realtime/realtime.module';
import { WorkersModule } from '../workers/workers.module';
import { WorkerTokenGuard } from '../workers/worker-token.guard';
import { PluginFileService } from './plugin-file.service';
import { PluginsController } from './plugins.controller';
import { PluginsService } from './plugins.service';

@Module({
  imports: [RealtimeModule, WorkersModule],
  controllers: [PluginsController],
  providers: [
    PluginsService,
    PluginFileService,
    WorkspaceAdminGuard,
    WorkerTokenGuard,
  ],
})
export class PluginsModule {}
