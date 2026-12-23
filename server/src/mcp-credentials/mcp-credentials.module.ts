import { Module } from '@nestjs/common';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { McpCredentialsController } from './mcp-credentials.controller';
import { CredentialsController } from './credentials.controller';
import { McpCredentialsService } from './mcp-credentials.service';

/**
 * MCP 凭证模块：定义 CRUD + 按主体存值（personal/workspace/platform）。
 *
 * - PrismaService 由全局 PrismaModule 提供；
 * - IdGeneratorService 由 RealtimeModule 导出；
 * - CredentialCryptoService（AES-256-GCM）在本模块提供并导出给 MCP 代理使用。
 */
@Module({
  imports: [RealtimeModule],
  controllers: [McpCredentialsController, CredentialsController],
  providers: [McpCredentialsService, CredentialCryptoService],
  exports: [McpCredentialsService, CredentialCryptoService],
})
export class McpCredentialsModule {}
