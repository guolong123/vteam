/**
 * T6 RegistryClient：注册 + 心跳 HTTP 客户端（架构决策 D1 全 push 三通道之注册/心跳）。
 *
 * - registerWorker：POST {serverUrl}/api/v1/workers/register（X-Worker-Token 鉴权，
 *   body = RegisterWorkerPayload）→ 响应 { workerId, heartbeatIntervalMs, serverTime }；
 *   非 2xx 抛错。
 * - sendHeartbeat：POST {serverUrl}/api/v1/workers/{id}/heartbeat（header 同，
 *   body = HeartbeatWorkerPayload）。失败抛错，由调用方（index.ts 定时器）捕获记录。
 * - registerWorkerWithRetry：注册失败指数退避重试（1s/2s/4s/8s/16s/30s 封顶），
 *   网络错/非 2xx 均视为失败；重试耗尽仍失败抛错（启动即失败，worker 退出）。
 *
 * worker 独立进程铁律：不 import server 代码（WORKER_TOKEN_HEADER 本地常量双写，
 * 与 server/src/workers/workers.constants.ts 的 x-worker-token 保持一致）。
 */

import {
  HeartbeatResponse,
  HeartbeatWorkerPayload,
  WorkerMetricsSnapshot,
  McpStatusEntry,
  PluginStatusEntry,
  RegisterWorkerPayload,
  WorkerCapabilities,
  WorkerCommand,
  WorkerHealth,
  WorkerLoad,
  WorkerUpdateState,
} from '../protocol/worker-protocol';
import { resolveCodeVersion } from '../code-version';

/** X-Worker-Token 鉴权 header（对齐 server workers.constants.ts WORKER_TOKEN_HEADER）。 */
export const WORKER_TOKEN_HEADER = 'x-worker-token';

/** server 全局路由前缀（对齐 server/src/main.ts setGlobalPrefix('api/v1')）。 */
const API_PREFIX = '/api/v1';

/** POST /workers/register 成功响应（对齐 server workers.service.ts register 返回）。 */
export interface RegisterResponse {
  workerId: string;
  heartbeatIntervalMs: number;
  serverTime: string;
  /**
   * 服务端数据库权威的并发上限（server 注册响应回带 DB 当前值）。
   * 旧 server 不携带（undefined）→ worker 保持本地有效值，不产生额外 reRegister。
   */
  maxInstances?: number;
}

export interface RegistryClientOptions {
  /** 所属工作空间 id（env WORKSPACE_ID）；缺省由服务端按既有归属/默认空间处理 */
  workspaceId?: string;
  /** 非默认空间的 worker 加入码（服务端校验） */
  joinToken?: string;
  /** server 基址（如 http://localhost:3000），尾斜杠容忍 */
  serverUrl: string;
  /** X-Worker-Token 鉴权 token（config.workerToken） */
  workerToken: string;
  /** worker 全局唯一 id（config.workerId） */
  workerId: string;
  /** 可选显示名（config.workerName） */
  workerName?: string;
  /** opencode CLI 版本（OpencodeServer.version / detectOpencodeVersion） */
  opencodeVersion: string;
  /** 能力声明（T6 由 index.ts 组装：maxInstances=1 + git 工具族） */
  capabilities: WorkerCapabilities;
  /** 注册时负载快照（默认 { instances: 0 }） */
  load?: WorkerLoad;
  /** C2：worker 默认模型 id（config.defaultModelId，env WORKER_DEFAULT_MODEL）；空不携带 */
  defaultModelId?: string;
  /** 内置 vteam MCP 地址覆盖（config.mcpUrl，env WORKER_MCP_URL）；空不携带 */
  mcpUrl?: string;
  /**
   * 上报的代码版本（worker-self-update Todo 2）。省略时由本模块就地解析
   * `resolveCodeVersion()`（env WORKER_CODE_VERSION > dist/version.js > 'dev'），
   * 故调用方无需改代码即自动带上版本；显式传入用于测试与将来的版本注入点。
   */
  codeVersion?: string;
  /**
   * 自更新执行状态（共享契约，见 protocol/worker-protocol.ts WORKER_UPDATE_STATES）。
   * 省略 = 不携带该键（旧 worker 形态，server 按「缺席 = 保留已有值」处理，不报错）。
   */
  updateState?: WorkerUpdateState;
  /** 最近一次自更新是否已被自动回滚（共享契约）；省略 = 不携带该键。 */
  rolledBack?: boolean;
  /** fetch 注入点（测试用）；默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
}

export interface HeartbeatOptions {
  serverUrl: string;
  workerToken: string;
  workerId: string;
  load: WorkerLoad;
  health: WorkerHealth;
  /** 资源指标快照（可选；省略 = 不携带该键） */
  metrics?: WorkerMetricsSnapshot;
  /** T8c：MCP 服务器状态快照（节流探测结果，可选） */
  mcpStatus?: McpStatusEntry[];
  /** OpenCode 插件状态快照（可选；旧 server 不带该字段也能工作） */
  pluginStatus?: PluginStatusEntry[];
  /** 上报代码版本；省略时同 register 就地 `resolveCodeVersion()` */
  codeVersion?: string;
  /** 自更新执行状态（共享契约）；省略 = 不携带该键 */
  updateState?: WorkerUpdateState;
  /** 最近一次自更新是否已被自动回滚（共享契约）；省略 = 不携带该键 */
  rolledBack?: boolean;
  fetchImpl?: typeof fetch;
}

export interface RegisterRetryOptions {
  /** 指数退避基数 ms；默认 1000（序列 1s/2s/4s/8s/16s/...） */
  baseDelayMs?: number;
  /** 单次退避封顶 ms；默认 30000 */
  maxDelayMs?: number;
  /** 最大重试次数（总尝试 = maxRetries + 1）；默认 8 */
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  logger?: { warn(message: string): void };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拼接 API 路径（serverUrl 尾斜杠容忍）。 */
export function apiUrl(serverUrl: string, path: string): string {
  const base = serverUrl.replace(/\/+$/, '');
  return `${base}${API_PREFIX}${path}`;
}

/**
 * POST {serverUrl}/api/v1/workers/register：单次注册。
 * 非 2xx 抛错（含 401 token 无效 / 400 DTO 校验失败），不做内部重试。
 */
export async function registerWorker(opts: RegistryClientOptions): Promise<RegisterResponse> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const body: RegisterWorkerPayload = {
    workerId: opts.workerId,
    ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    ...(opts.joinToken ? { joinToken: opts.joinToken } : {}),
    name: opts.workerName,
    opencodeVersion: opts.opencodeVersion,
    capabilities: opts.capabilities,
    load: opts.load ?? { instances: 0 },
    ...(opts.defaultModelId ? { defaultModelId: opts.defaultModelId } : {}),
    ...(opts.mcpUrl ? { mcpUrl: opts.mcpUrl } : {}),
    codeVersion: opts.codeVersion ?? resolveCodeVersion(),
    // 自更新状态字段条件携带：undefined 时**不产生键**——旧形态 payload 逐字不变
    // （register 既有 spec 用整包 toEqual 断言，缺席语义即「没上报」）。
    ...(opts.updateState !== undefined ? { updateState: opts.updateState } : {}),
    ...(opts.rolledBack !== undefined ? { rolledBack: opts.rolledBack } : {}),
  };
  const response = await fetchImpl(apiUrl(opts.serverUrl, '/workers/register'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [WORKER_TOKEN_HEADER]: opts.workerToken,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`注册失败: HTTP ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as RegisterResponse;
}

/**
 * POST {serverUrl}/api/v1/workers/{id}/heartbeat：单次心跳。
 * 失败抛错（网络错 / 非 2xx，404 = worker 未注册），由调用方定时器捕获记录。
 * T4a：返回解析后的响应体（含可选 commands 下行命令），调用方据此分派处理。
 */
export async function sendHeartbeat(opts: HeartbeatOptions): Promise<HeartbeatResponse> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const body: HeartbeatWorkerPayload = {
    workerId: opts.workerId,
    load: opts.load,
    health: opts.health,
    ...(opts.metrics !== undefined ? { metrics: opts.metrics } : {}),
    ...(opts.mcpStatus !== undefined && opts.mcpStatus.length > 0
      ? { mcpStatus: opts.mcpStatus }
      : {}),
    ...(opts.pluginStatus !== undefined ? { pluginStatus: opts.pluginStatus } : {}),
    codeVersion: opts.codeVersion ?? resolveCodeVersion(),
    ...(opts.updateState !== undefined ? { updateState: opts.updateState } : {}),
    ...(opts.rolledBack !== undefined ? { rolledBack: opts.rolledBack } : {}),
  };
  const response = await fetchImpl(
    apiUrl(opts.serverUrl, `/workers/${encodeURIComponent(opts.workerId)}/heartbeat`),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [WORKER_TOKEN_HEADER]: opts.workerToken,
      },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(`心跳失败: HTTP ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as HeartbeatResponse;
}

/** T4a：从心跳响应提取待执行命令（无命令返回空数组，兼容旧 server）。 */
export function extractCommands(response: HeartbeatResponse): WorkerCommand[] {
  return response.commands ?? [];
}

/**
 * worker-self-update Todo 2：从心跳响应提取 server 期望的代码版本。
 *
 * 与 {@link extractCommands} 同样按「旧 server / 未配置 env → undefined」降级。
 * **本轮只读取不执行**——比对与更新执行属更新执行任务的职责，此处保持通道畅通即可。
 */
export function extractExpectedVersion(
  response: HeartbeatResponse,
): string | undefined {
  const raw = response.expectedVersion;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 注册 + 指数退避重试：1s/2s/4s/8s/16s/30s 封顶（maxDelayMs）。
 * 网络错与非 2xx 均计入失败；重试耗尽仍失败则抛错（worker 启动即失败）。
 */
export async function registerWorkerWithRetry(
  opts: RegistryClientOptions,
  retryOpts: RegisterRetryOptions = {},
): Promise<RegisterResponse> {
  const baseDelayMs = retryOpts.baseDelayMs ?? 1000;
  const maxDelayMs = retryOpts.maxDelayMs ?? 30_000;
  const maxRetries = retryOpts.maxRetries ?? 8;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
      retryOpts.logger?.warn?.(`[registry] 注册失败，${delay}ms 后进行第 ${attempt} 次重试`);
      await sleep(delay);
    }
    try {
      return await registerWorker({ ...opts, fetchImpl: retryOpts.fetchImpl ?? opts.fetchImpl });
    } catch (err) {
      lastError = err;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`注册重试 ${maxRetries} 次仍失败: ${message}`);
}
