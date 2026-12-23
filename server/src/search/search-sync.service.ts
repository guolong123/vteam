import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { onSearchWrite, type SearchWriteEvent } from './search-write-bus';
import {
  syncArtifactById,
  syncIssueById,
  syncMemoryById,
  syncMessageById,
  syncTaskById,
} from './search-indexer';

/**
 * 检索投影同步服务（search 域 P0）。
 *
 * 订阅 `search-write-bus` 的业务写入事件，把受影响对象重读并重建 search_docs 投影：
 * - 同一对象短时间内的多次写入合并为一次（30ms 合并窗口，也避开事务尚未提交的读取竞态）；
 * - 同一对象串行执行，避免并发覆盖乱序；
 * - 失败只记 warn 日志（投影是派生数据，可由回填脚本重建），绝不影响业务写入。
 */
@Injectable()
export class SearchSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchSyncService.name);
  private unsubscribe?: () => void;
  private readonly pending = new Map<string, () => Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly chains = new Map<string, Promise<void>>();

  /** 事件合并窗口：等事务提交后再读最新行（ms）。 */
  static readonly COALESCE_WINDOW_MS = 30;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    this.unsubscribe = onSearchWrite((event) => this.handleEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pending.clear();
  }

  /** 事件 → 同步任务（model+id 维度合并）。 */
  private handleEvent(event: SearchWriteEvent): void {
    const result = event.result as Record<string, unknown> | null;
    if (!result || typeof result !== 'object') return;
    const id = typeof result.id === 'string' ? result.id : null;
    const workspaceId =
      typeof result.workspaceId === 'string' ? result.workspaceId : undefined;

    let key: string | null = null;
    let run: (() => Promise<void>) | null = null;
    switch (event.model) {
      case 'Memory':
        if (id) {
          key = `memory:${id}`;
          run = () => syncMemoryById(this.prisma, id, workspaceId);
        }
        break;
      case 'Issue':
        if (id) {
          key = `issue:${id}`;
          run = () => syncIssueById(this.prisma, id, workspaceId);
        }
        break;
      case 'Task':
        if (id) {
          key = `task:${id}`;
          run = () => syncTaskById(this.prisma, id, workspaceId);
        }
        break;
      case 'Message':
        if (id) {
          key = `message:${id}`;
          run = () => syncMessageById(this.prisma, id, workspaceId);
        }
        break;
      case 'Artifact':
        if (id) {
          key = `artifact:${id}`;
          run = () => syncArtifactById(this.prisma, id, workspaceId);
        }
        break;
      case 'ArtifactVersion': {
        const artifactId =
          typeof result.artifactId === 'string' ? result.artifactId : null;
        if (artifactId) {
          key = `artifact:${artifactId}`;
          run = () => syncArtifactById(this.prisma, artifactId, workspaceId);
        }
        break;
      }
      default:
        break;
    }
    if (!key || !run) return;

    this.pending.set(key, run);
    if (!this.timers.has(key)) {
      const timer = setTimeout(() => {
        this.timers.delete(key);
        const task = this.pending.get(key);
        this.pending.delete(key);
        if (task) this.enqueue(key, task);
      }, SearchSyncService.COALESCE_WINDOW_MS);
      // 不阻止进程退出（脚本/测试场景）
      (timer as { unref?: () => void }).unref?.();
      this.timers.set(key, timer);
    }
  }

  /** 同一 key 串行执行（后一次等前一次结束）；错误吞掉记日志。 */
  private enqueue(key: string, task: () => Promise<void>): void {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(task)
      .catch((err: unknown) => {
        this.logger.warn(
          `search projection sync failed key=${key}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        if (this.chains.get(key) === next) this.chains.delete(key);
      });
    this.chains.set(key, next);
  }
}
