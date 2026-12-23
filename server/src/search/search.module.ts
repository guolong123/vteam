import { Module } from '@nestjs/common';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { SearchSyncService } from './search-sync.service';

/**
 * 统一检索模块（search 域 P0）。
 *
 * - SearchService：检索投影查询（REST /search 与 platform MCP `search` 工具共用）；
 * - SearchSyncService：订阅 Prisma 写事件（search-write-bus）增量同步 search_docs；
 * - PrismaService 由全局 PrismaModule 提供，无额外模块依赖（与业务域解耦）；
 * - WorkspaceAdminGuard 复用 users/admin.guard 同款（无状态，仅依赖 PrismaService），
 *   注册为 provider 供 `POST /search/reindex` 管理端点使用。
 */
@Module({
  controllers: [SearchController],
  providers: [SearchService, SearchSyncService, WorkspaceAdminGuard],
  exports: [SearchService, SearchSyncService],
})
export class SearchModule {}
