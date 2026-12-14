import { Module } from '@nestjs/common';
import { McpCredentialsModule } from '../mcp-credentials/mcp-credentials.module';
import { WorkerTokenGuard } from '../workers/worker-token.guard';
import { McpProxyController } from './mcp-proxy.controller';
import { McpProxyService } from './mcp-proxy.service';
import { McpProxyUpstreamPool } from './mcp-proxy.upstream-pool';
import { McpProxyUserResolver } from './mcp-proxy.user-resolver';

/**
 * MCP 凭证代理模块。
 *
 * - 下游端点：`POST /api/v1/mcp-proxy/:serverId`（WorkerTokenGuard）。
 * - 上游连接池按 `(server, subject, credentialVersion)` 维护。
 * - 凭证解密复用 McpCredentialsModule 导出的 CredentialCryptoService。
 */
@Module({
  imports: [McpCredentialsModule],
  controllers: [McpProxyController],
  providers: [
    McpProxyService,
    McpProxyUserResolver,
    McpProxyUpstreamPool,
    WorkerTokenGuard,
  ],
  exports: [McpProxyService],
})
export class McpProxyModule {}
