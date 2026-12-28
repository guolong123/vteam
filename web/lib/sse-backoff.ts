/**
 * SSE 重连退避与订阅释放的纯函数（供 hooks/use-sse.ts 复用，可被 lib-unit 直接测试）。
 */

/** 断线重连基础延迟（ms）。 */
export const RECONNECT_BASE_DELAY_MS = 1000;

/** 断线重连延迟上限（ms）。 */
export const RECONNECT_MAX_DELAY_MS = 30_000;

/** 指数上限：2**5 * 1000 = 32000 已超过上限，再增大 exponent 无意义。 */
const MAX_EXPONENT = 5;

/**
 * 指数退避 + 抖动延迟（ms）：
 *   min(30000, 1000 * 2**min(attempt, 5)) * (0.8 + 0.4 * random())
 * - attempt 为连续失败次数（0 起），首次失败基础延迟 1000ms
 * - 抖动落在 [0.8, 1.2)，避免多客户端同时重连打垮服务端
 * - random 可注入以保证单测确定性，默认 Math.random
 */
export function computeReconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const base = Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * 2 ** Math.min(safeAttempt, MAX_EXPONENT),
  );
  return base * (0.8 + 0.4 * random());
}

/** 连接池条目最小形状：持有 listener 集合与订阅者引用计数。 */
export interface ListenerConnection<L> {
  listeners: Set<L>;
  refCount: number;
}

/**
 * 按 listener 对象身份在连接池中定位**当前持有它**的连接，
 * 删除该 listener 并递减该连接的 refCount，返回被释放的连接。
 *
 * 背景（token 迁移合并分支缺陷）：旧连接的订阅者被并入新 key 的 existing 连接后，
 * effect cleanup 若按闭包捕获的旧 conn 递减，旧 conn 的 refCount 已归零，
 * 而 existing.refCount 不会减、existing.listeners 里留下死 listener，
 * 最后一个订阅者退出也永不关闭 → 孤儿 EventSource 泄漏。
 * 按 listener 反查持有者可保证合并后仍减到 existing。
 */
export function releaseListenerFromPool<L, C extends ListenerConnection<L>>(
  pool: Map<string, C>,
  listener: L,
): C | null {
  for (const conn of pool.values()) {
    if (!conn.listeners.has(listener)) continue;
    conn.listeners.delete(listener);
    conn.refCount--;
    return conn;
  }
  return null;
}
