import { test, expect } from "@playwright/test";
import {
  computeReconnectDelay,
  releaseListenerFromPool,
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
} from "@/lib/sse-backoff";
import { computeReconnectDelay as exportedFromHook } from "@/hooks/use-sse";

/**
 * SSE 退避与订阅释放 · 纯函数单测（lib-unit）
 * =============================================
 * 1. 固定 1s 重连在服务端故障/断网时会放大带宽与连接风暴：
 *    onerror 改为指数退避 + [0.8, 1.2) 抖动，上限 30s，收到消息帧归零。
 * 2. token 续期触发的合并迁移会把 listener 搬入新 key 的 existing 连接，
 *    cleanup 必须按 listener 身份反查**当前持有者**并减其 refCount，
 *    否则 existing.refCount 永不归零 → 孤儿 EventSource 泄漏。
 */

test("computeReconnectDelay：指数序列与 30s 上限（random=()=>0 取 0.8 倍下界）", () => {
  const bases = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
  bases.forEach((base, attempt) => {
    expect(computeReconnectDelay(attempt, () => 0)).toBe(base * 0.8);
  });
  expect(computeReconnectDelay(100, () => 0)).toBe(RECONNECT_MAX_DELAY_MS * 0.8);
  expect(exportedFromHook(0, () => 0)).toBe(computeReconnectDelay(0, () => 0));
});

test("computeReconnectDelay：抖动严格落在 [0.8 * base, 1.2 * base)", () => {
  for (let attempt = 0; attempt <= 8; attempt++) {
    const base = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(attempt, 5));
    const min = computeReconnectDelay(attempt, () => 0);
    const maxExclusive = computeReconnectDelay(attempt, () => 0.999999);
    expect(min).toBe(base * 0.8);
    expect(maxExclusive).toBeLessThan(base * 1.2);
    expect(computeReconnectDelay(attempt, () => 0.5)).toBe(base);
  }
});

test("computeReconnectDelay：非法 attempt 安全回退到 0", () => {
  expect(computeReconnectDelay(-3, () => 0)).toBe(RECONNECT_BASE_DELAY_MS * 0.8);
  expect(computeReconnectDelay(Number.NaN, () => 0)).toBe(RECONNECT_BASE_DELAY_MS * 0.8);
  expect(computeReconnectDelay(2.9, () => 0)).toBe(4000 * 0.8);
});

test("releaseListenerFromPool：合并迁移后按 listener 反查当前持有者（existing），而非旧 conn", () => {
  const listenerA = () => {};
  const listenerB = () => {};
  const oldConn = { listeners: new Set([listenerA]), refCount: 1 };
  const existing = { listeners: new Set([listenerB, listenerA]), refCount: 3 };
  // 模拟 reconnectWithFreshToken 合并分支：listener 已搬入 existing，旧 conn 清空归零
  oldConn.listeners = new Set();
  oldConn.refCount = 0;
  const pool = new Map([
    ["old-token|-|all", oldConn],
    ["new-token|-|all", existing],
  ]);

  const released = releaseListenerFromPool(pool, listenerA);
  expect(released).toBe(existing);
  expect(existing.listeners.has(listenerA)).toBe(false);
  expect(existing.listeners.has(listenerB)).toBe(true);
  expect(existing.refCount).toBe(2);
  // 旧连接引用计数不受影响
  expect(oldConn.refCount).toBe(0);

  // 重复 cleanup（StrictMode / 双卸载）幂等，不再误减任何连接
  expect(releaseListenerFromPool(pool, listenerA)).toBeNull();
  expect(existing.refCount).toBe(2);
});

test("releaseListenerFromPool：逐个释放所有订阅者，refCount 归零可触发延迟关闭", () => {
  const l1 = () => {};
  const l2 = () => {};
  const conn = { listeners: new Set([l1, l2]), refCount: 2 };
  const pool = new Map([["tok|-|all", conn]]);

  expect(releaseListenerFromPool(pool, l1)).toBe(conn);
  expect(conn.refCount).toBe(1);
  expect(releaseListenerFromPool(pool, l2)).toBe(conn);
  expect(conn.refCount).toBe(0);
  expect(conn.listeners.size).toBe(0);
  expect(releaseListenerFromPool(pool, l2)).toBeNull();
});
