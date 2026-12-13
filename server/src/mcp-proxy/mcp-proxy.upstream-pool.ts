import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  MCP_PROXY_POOL_IDLE_MS,
  MCP_PROXY_POOL_MAX_PER_SERVER,
  MCP_PROXY_SERVER_NAME,
  MCP_PROXY_SERVER_VERSION,
} from './mcp-proxy.constants';

interface PooledClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

interface PoolEntry {
  serverId: string;
  lastUsed: number;
  promise: Promise<PooledClient>;
}

/**
 * 上游 MCP session 池。
 *
 * 背景：代理对下游只有一条连接，但上游凭证按调用者变化。header 在 MCP transport
 * 创建时固定，因此每个 `(server, subject, credential version)` 需要一条上游连接；
 * 池把这件事藏起来，下游完全无感。
 *
 * - key 含 credentialId + updatedAt：轮换后自然新连接。
 * - 空闲 TTL + 每 server 上限 + LRU 淘汰，防多用户把连接数打爆。
 * - 无状态上游（MCP 2026-07-28）同样复用；只是每条更轻。
 */
@Injectable()
export class McpProxyUpstreamPool implements OnModuleDestroy {
  private readonly logger = new Logger(McpProxyUpstreamPool.name);
  private readonly entries = new Map<string, PoolEntry>();

  async acquire(input: {
    key: string;
    serverId: string;
    url: string;
    headers: Record<string, string>;
  }): Promise<Client> {
    this.evictIdle();
    const existing = this.entries.get(input.key);
    if (existing) {
      existing.lastUsed = Date.now();
      return (await existing.promise).client;
    }

    this.evictOverLimit(input.serverId);
    const entry: PoolEntry = {
      serverId: input.serverId,
      lastUsed: Date.now(),
      promise: this.create(input.url, input.headers),
    };
    this.entries.set(input.key, entry);
    try {
      return (await entry.promise).client;
    } catch (e) {
      this.entries.delete(input.key);
      throw e;
    }
  }

  /** 主动作废某条连接（401/404 或凭证轮换时）。 */
  async invalidate(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    await this.closeEntry(entry);
  }

  async onModuleDestroy(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled(entries.map((entry) => this.closeEntry(entry)));
  }

  private async create(
    url: string,
    headers: Record<string, string>,
  ): Promise<PooledClient> {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
    });
    const client = new Client({
      name: MCP_PROXY_SERVER_NAME,
      version: MCP_PROXY_SERVER_VERSION,
    });
    await client.connect(transport);
    return { client, transport };
  }

  private evictIdle(): void {
    const cutoff = Date.now() - MCP_PROXY_POOL_IDLE_MS;
    for (const [key, entry] of this.entries) {
      if (entry.lastUsed < cutoff) {
        this.entries.delete(key);
        void this.closeEntry(entry);
      }
    }
  }

  private evictOverLimit(serverId: string): void {
    const sameServer = [...this.entries.entries()]
      .filter(([, entry]) => entry.serverId === serverId)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (sameServer.length >= MCP_PROXY_POOL_MAX_PER_SERVER) {
      const [key, entry] = sameServer.shift()!;
      this.entries.delete(key);
      void this.closeEntry(entry);
    }
  }

  private async closeEntry(entry: PoolEntry): Promise<void> {
    try {
      const { client } = await entry.promise;
      await client.close();
    } catch (e) {
      this.logger.warn(
        `上游 MCP 连接关闭失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
