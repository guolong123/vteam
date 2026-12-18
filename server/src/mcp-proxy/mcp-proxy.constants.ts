/**
 * MCP 凭证代理常量与纯函数。
 */

export const MCP_PROXY_SERVER_NAME = 'vteam-mcp-proxy';
export const MCP_PROXY_SERVER_VERSION = '1.0.0';

/**
 * 代理对外声明的 MCP 协议版本（仅 legacy 2025-era）。
 *
 * `server/discover` 是 MCP 2026-07-28 修订新增的协议协商方法：新版客户端会先探测它，
 * 若返回结果里没有 modern 版本重叠则自动回退到 legacy `initialize` 握手。
 * 代理目前实现的是 legacy JSON-RPC 子集（initialize / ping / tools/list / tools/call），
 * 故这里必须**不包含** `2026-07-28`，避免客户端误切换 modern wire 后请求失败。
 */
export const MCP_PROXY_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
] as const;

/** modern `server/discover` 结果中承载服务端标识的 `_meta` 键。 */
export const MCP_PROXY_SERVER_INFO_META_KEY =
  'io.modelcontextprotocol/serverInfo';

/** 默认上游调用超时（可用 MCP_PROXY_TIMEOUT_MS 覆盖）。 */
export const MCP_PROXY_DEFAULT_TIMEOUT_MS = 120_000;

/** 上游 session 池空闲回收时间。 */
export const MCP_PROXY_POOL_IDLE_MS = 10 * 60_000;

/** 单 server 池上限（防多用户把连接数打爆）。 */
export const MCP_PROXY_POOL_MAX_PER_SERVER = 100;

/**
 * 引擎 sessionID 的 `_meta` 键（按优先级）。
 * - `ai.opencode/sessionID`：opencode v2 每次 tools/call 都会带；
 * - `session_id`：dsh 社区插件（dsh-plugin-mcp-session-meta）的键。
 *
 * ⚠️ 这是**路由线索，不是认证**：调用方仍必须是持 worker token 的 worker，
 * 且 session 必须属于该 worker（见 user-resolver）。
 */
export const MCP_PROXY_SESSION_META_KEYS = [
  'ai.opencode/sessionID',
  'session_id',
] as const;

/** 从 `_meta` 读引擎 sessionID；非字符串/空串视为缺失。 */
export function readEngineSessionId(
  meta: Record<string, unknown> | undefined,
): string | null {
  if (!meta) return null;
  for (const key of MCP_PROXY_SESSION_META_KEYS) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

/** 剥离 vteam/opencode 专属元数据，不把内部 sessionID 泄漏给上游。 */
export function stripClientMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if ((MCP_PROXY_SESSION_META_KEYS as readonly string[]).includes(key)) {
      continue;
    }
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export const MCP_PROXY_ERRORS = {
  SESSION_REQUIRED: 'MCP_PROXY_SESSION_REQUIRED',
  SESSION_UNKNOWN: 'MCP_PROXY_SESSION_UNKNOWN',
  CREDENTIAL_MISSING: 'MCP_PROXY_CREDENTIAL_MISSING',
  CREDENTIAL_FORBIDDEN: 'MCP_PROXY_CREDENTIAL_FORBIDDEN',
  UPSTREAM_UNAUTHORIZED: 'MCP_PROXY_UPSTREAM_UNAUTHORIZED',
  UPSTREAM_UNAVAILABLE: 'MCP_PROXY_UPSTREAM_UNAVAILABLE',
  SERVER_NOT_FOUND: 'MCP_PROXY_SERVER_NOT_FOUND',
  SERVER_FORBIDDEN: 'MCP_PROXY_SERVER_FORBIDDEN',
  LOCAL_UNSUPPORTED: 'MCP_PROXY_LOCAL_UNSUPPORTED',
  INVALID_PARAMS: 'MCP_PROXY_INVALID_PARAMS',
  UNKNOWN_TOOL: 'MCP_PROXY_UNKNOWN_TOOL',
} as const;

/** 代理内部错误：带平台错误码与 JSON-RPC 错误码。 */
export class McpProxyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly rpcCode: number = -32000,
  ) {
    super(message);
    this.name = 'McpProxyError';
  }
}
