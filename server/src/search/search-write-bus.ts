/**
 * 检索投影写事件总线（极简进程内订阅）。
 *
 * PrismaService 的 `$allOperations` 扩展在业务写入成功后向这里广播
 * `{model, operation, result}`；SearchSyncService 订阅后按记录 id 重读并重建
 * 对应投影（search_docs）。没有订阅者（单测/脚本）时是纯 no-op，不改变任何业务语义。
 *
 * 约定：
 * - 监听器异常绝不能影响业务写入（emit 内 try/catch；异步任务自行吞错记日志）；
 * - 只广播白名单模型（search.constants 的 SEARCH_SYNC_MODELS），避免所有表写入产生开销；
 * - 投影写入只写 SearchDoc，不在白名单内，不会递归触发。
 */
import { SEARCH_SYNC_MODELS } from './search.constants';

export interface SearchWriteEvent {
  model: string;
  operation: string;
  result: unknown;
}

export type SearchWriteListener = (event: SearchWriteEvent) => void;

const WATCHED: ReadonlySet<string> = new Set(SEARCH_SYNC_MODELS);

const listeners = new Set<SearchWriteListener>();

/** 订阅写事件；返回取消订阅函数。 */
export function onSearchWrite(listener: SearchWriteListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 业务写入成功后广播（由 PrismaService 扩展调用）。
 * 非白名单模型 / 无结果 / 无监听者直接返回；同步异常吞掉，保证业务写入不受影响。
 */
export function emitSearchWrite(event: SearchWriteEvent): void {
  if (!WATCHED.has(event.model)) return;
  if (event.result === null || event.result === undefined) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      void err; // 监听器不得影响业务写入
    }
  }
}

/** 仅供测试清理监听器。 */
export function __resetSearchWriteListeners(): void {
  listeners.clear();
}
