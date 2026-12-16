/**
 * JSON 载荷大小上限（防超长 SSE 帧 / serve 响应把 V8 堆打爆）。
 *
 * 背景：v2 事件流逐帧 `JSON.parse`，readJson 也整段 `JSON.parse`。
 * 一个超大工具输出/附件会让进程直接 `Reached heap limit`，且发生在任何
 * message-part 截断之前。默认值取得足够宽（正常帧远小于此），可经 env 调整。
 */

/** 单条 SSE data 帧默认上限（字符数）。 */
export const DEFAULT_MAX_EVENT_FRAME_CHARS = 16 * 1024 * 1024;

/** 单次 serve JSON 响应默认上限（字符数）。 */
export const DEFAULT_MAX_JSON_RESPONSE_CHARS = 64 * 1024 * 1024;

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** SSE 单帧上限：env `V2_EVENT_MAX_FRAME_CHARS`。 */
export function maxEventFrameChars(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return positiveInt(env.V2_EVENT_MAX_FRAME_CHARS, DEFAULT_MAX_EVENT_FRAME_CHARS);
}

/** serve JSON 响应上限：env `V2_JSON_MAX_RESPONSE_CHARS`。 */
export function maxJsonResponseChars(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return positiveInt(
    env.V2_JSON_MAX_RESPONSE_CHARS,
    DEFAULT_MAX_JSON_RESPONSE_CHARS,
  );
}
