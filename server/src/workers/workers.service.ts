import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  NotImplementedException,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { resolveWorkspaceByWorkerToken } from '../common/tenant/worker-space-token';
import {
  MODEL_ERRORS,
  ModelProviderConfigEntry,
} from '../models/models.constants';
import { ModelsService } from '../models/models.service';
import { PrismaService } from '../prisma/prisma.service';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import {
  getTenantContext,
  runWithTenant,
} from '../common/tenant/tenant-context';
import { TENANT_WORKSPACE_ID } from '../common/tenant/tenant.constants';
import { SESSION_STATUS } from '../common/constants/event.constants';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { McpStatusEntryDto } from '../mcp-servers/dto/mcp-status.dto';
import { HeartbeatWorkerDto } from './dto/heartbeat-worker.dto';
import { normalizeWorkerMetricsSnapshot } from './metrics/worker-metric-catalog';
import { runtimeMetrics } from '../metrics/metrics-runtime';
import { RegisterWorkerDto } from './dto/register-worker.dto';
import { UpdateWorkerModelDto } from './dto/update-worker-model.dto';
import {
  WORKER_ERRORS,
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_OFFLINE_TIMEOUT_MS,
  WORKER_STATUS,
  WORKER_TOKEN_BCRYPT_ROUNDS,
} from './workers.constants';
import {
  normalizeReportedCodeVersion,
  resolveExpectedCodeVersion,
} from './worker-code-version';
import {
  isSameOpencodeVersion,
  normalizeOpencodeVersion,
} from './worker-version';
import {
  buildUpgradeHint,
  resolveCanSelfUpdate,
  resolveInstallKind,
  resolvePublicBaseUrl,
  selfUpdateDisabledReason,
} from './worker-upgrade-hint';
import {
  computeUpdateAvailable,
  isCodeVersionAligned,
  normalizeReportedUpdateState,
  WORKER_UPDATE_STATES,
} from './worker-update-state';

/** schema Worker.capabilities Json 形状。 */
interface WorkerCapabilitiesShape {
  maxInstances: number;
  skills?: string[];
  tools?: string[];
}

/** schema Worker.load Json 形状。 */
interface WorkerLoadShape {
  instances: number;
}

/**
 * worker-self-update Todo 3：`POST /workers/:id/update` 的响应状态字面量。
 * 恒为 'pending'——本端点只负责入队，「已执行/已完成/已回滚」都不是 server 能断言的事实
 * （它们由 worker 上报的 codeVersion/updateState/rolledBack 表达，见 GET /workers 出参）。
 */
const UPDATE_REQUEST_STATUS = 'pending';

/** P5：心跳 token 校验缓存 TTL ms（30s = 3 次心跳窗口，token 轮换后 30s 内旧结果过期）。 */
const TOKEN_CHECK_TTL_MS = 30_000;

/** 调度需求声明（T10 WorkerDispatcher 分派时传入）。 */

/**
 * 从 worker capabilities Json 读取引擎类型（P6）。
 *
 * 缺省 `opencode`：兼容全部存量 worker（它们的 capabilities 里没有 engine 键）。
 */
export function readWorkerEngine(capabilities: unknown): 'opencode' | 'dsh' {
  if (capabilities === null || typeof capabilities !== 'object')
    return 'opencode';
  const engine = (capabilities as { engine?: unknown }).engine;
  return engine === 'dsh' ? 'dsh' : 'opencode';
}

export interface AssignmentRequirement {
  /**
   * P6：要求的执行引擎（省略 = `opencode`，保持既有行为）。
   * 引擎不同时 worker 直接出候选（不同引擎不参与 opencode 版本比对）。
   */
  engine?: 'opencode' | 'dsh';
  /** 要求的 opencode 版本（精确匹配；省略则接受任意版本；仅 engine=opencode 时生效） */
  opencodeVersion?: string;
  /** 需要的并发实例槽位（默认 1） */
  instances?: number;
  /**
   * C7：要求的模型 id（`providerID/modelID`，对齐 models 目录 id 格式；省略则不过滤）。
   * 候选 worker 须满足：availability 含该 enabled 模型 或 defaultModelId 匹配；从未上报
   * （availability 无行）降级不受过滤约束（过渡期兼容）。
   */
  modelId?: string;
  /**
   * 首选（置顶）worker id —— **候选内偏好**，不是硬绑定：
   * - 仅当该 id 出现在通过全部四道既有过滤（① status≠offline ② 剩余容量>=需求
   *   ③ opencodeVersion 匹配 ④ matchesModelRequirement）的候选集里，才被直接选用；
   * - 否则一律忽略并回退到自动调度（`ranked[0]`），并且只 `logger.warn` 记录原因，
   *   **绝不因置顶不可用而 throw「无可用 worker」或等待其恢复**；
   * - 另有一条**仅置顶专属**的附加条件（B1，见 assignWorker）：`modelId` 非空且置顶
   *   worker 从未上报模型能力（modelAvailabilities 为空）时视为未命中。
   * - 省略（undefined）时行为与今日逐字节一致——9 处既有无参/仅 workerId 的调用方不受影响。
   */
  preferredWorkerId?: string;
}

/** 下行命令 type 枚举（T4a 命令通道；09 §3.9 预留 {command?}，pull 模型心跳携带）。 */
export const WORKER_COMMAND_TYPES = {
  /** 资源（skills/tools/mcp/plugins 配置）变更：worker 重拉 + 注入 + 热重载。 */
  RELOAD_CONFIG: 'reload-config',
  /** 检查指定 npm/Git 插件更新；payload {pluginId}。 */
  PLUGIN_CHECK: 'plugin-check',
  /** 更新指定 npm/Git 插件；payload {pluginId}。 */
  PLUGIN_UPDATE: 'plugin-update',
  /**
   * C5：模型凭据下发——worker 写 auth.json（XDG_DATA_HOME 覆盖）注入 + 重启生效。
   * 命令一次有效（心跳取出即清空）；token 只经下行命令明文传输，不落 worker 日志。
   */
  MODEL_CREDENTIALS: 'model-credentials',
  /**
   * UX-01：管理员远程重启——worker 心跳取出后经 RestartCoordinator 重启 serve
   * （无活跃会话立即执行 + reRegister，有活跃会话挂起等归零）。worker 是独立
   * 进程/容器，server 无进程控制能力，命令经心跳下行（T4a pull 模型）落地。
   */
  RESTART: 'restart',
  /**
   * UX-01：管理员远程下线——server 立即标 offline（调度器停止分配），命令经心跳
   * 下发后 worker 优雅退出进程（停心跳 + flush 事件 + stop serve + exit）；进程
   * 退出后心跳停止，30s 健康检查兜底维持 offline。
   */
  SHUTDOWN: 'shutdown',
  /**
   * 仓库凭证下发——worker 幂等写 ~/.keta-git-creds.json（600 权限，**不重启 serve**，
   * git 工具每次执行读文件）。命令一次有效（心跳取出即清空）；key 只经下行命令
   * 明文传输，不落 worker 日志。按 worker 承载活跃 agent 的授权仓库过滤打包。
   */
  GIT_CREDENTIALS: 'git-credentials',
  /**
   * worker-self-update：管理员在 Worker 节点页点【更新】→ 本命令入队 → worker 下次心跳
   * 取出 → 执行器（Todo 4）空闲时下载 tarball、校验 sha256、备份 dist.prev、覆盖并重启。
   *
   * 走既有 T4a commands 通道（**不新建并行指令字段/内存 map**，见 plan Must-NOT）：
   * `{ type:'update-worker', resourceVersion: <期望版本> }` 即计划里的
   * `{kind:'update-worker', version}` 的同一件事，套在本通道 worker 侧已解析的
   * `{type, resourceVersion, payload?}` 信封里——dispatchCommands 按 `type` 分发、
   * 从 `resourceVersion` 取目标版本，与 model-credentials 同形，故无需 payload。
   * 命令一次有效：心跳取出即清空（取出 ≠ 执行完毕；执行结果由 codeVersion 对齐 /
   * rolledBack 上报经 heartbeat 的收敛规则闭环）。
   */
  UPDATE_WORKER: 'update-worker',
  /**
   * 管理员服务端改并发上限——PATCH /workers/:id 携带 maxInstances 时：先写
   * Worker.capabilities.maxInstances（服务端容量数学即刻生效），再经 T4a 心跳命令
   * 通道把新值推给在线 worker（worker 侧持久化到本地并按新上限运行）。
   *
   * 走既有 commands 通道（与 model-credentials 同形），payload 为 `{ maxInstances }`。
   * 命令一次有效：心跳取出即清空；离线 worker 排队，恢复上线后由心跳取出执行。
   */
  SET_MAX_INSTANCES: 'set-max-instances',
} as const;

export type WorkerCommandType =
  (typeof WORKER_COMMAND_TYPES)[keyof typeof WORKER_COMMAND_TYPES];

/**
 * C5：模型凭据下发条目（provider → 明文 API key，server 解密后经下行命令下发）。
 * token 仅存在于下行命令（心跳取出即清空，一次性），worker 侧只写入 auth.json。
 */
export interface ModelCredentialEntry {
  providerID: string;
  key: string;
}

/**
 * C5：model-credentials 命令负载（对齐 worker ModelCredentialsPayload）。
 * targetWorkerIds 空 = 全量（定向走 enqueueCommand、全量走 broadcastCommand，
 * worker 侧仅消费 providerKeys + providerConfigs，targetWorkerIds 为元数据）。
 */
export interface ModelCredentialsPayload {
  providerKeys: ModelCredentialEntry[];
  /** 定向 worker id 列表；空 = 全量下发 */
  targetWorkerIds?: string[];
  /**
   * C6：opencode.json `provider` 段全量状态（providerID → baseUrl + models，
   * 对齐 worker ModelProviderConfigEntry 双写）。undefined = 不触碰配置文件
   * （旧 server 向后兼容）；{} = 清空全部 provider 配置。
   */
  providerConfigs?: Record<string, ModelProviderConfigEntry>;
  /**
   * v2：**已吊销**凭据的 providerID 全量清单（integration 维度的删除信号）。
   * worker 据此删除 serve credential store（`DELETE /api/credential/:id`）里对应的行
   * ——否则 vteam 侧删了 key、serve 还拿旧 key 继续跑。
   * undefined = 旧 worker（忽略）；[] = 明确没有吊销项。配置段 provider 的吊销
   * 仍走 opencode.json（worker 侧过滤掉这些 id）。
   */
  revokedProviderIDs?: string[];
}

/**
 * 仓库凭证下发条目（repoUrl → 明文 SSH 私钥/HTTPS token，server 解密后经下行命令下发）。
 * 凭证面=worker 级：同 worker 承载的活跃 agent 共享已下发凭证（工具层按 repoUrl 白名单校验）。
 */
export interface GitCredentialEntry {
  repoUrl: string;
  authType: string;
  key: string;
  /** 脱敏标识（透传，worker 落盘供审计比对，不含明文）。 */
  fingerprint: string;
  /** 该仓库在 worker 凭证面上的最高授权权限（write > read；push 工具据此校验 write）。 */
  permission?: string;
}

/**
 * git-credentials 命令负载（对齐 worker GitCredentialsPayload，todo 3 双写）。
 * targetWorkerIds 空 = 全量；credentials 为空数组 = 清下发（吊销后 worker 移除条目）。
 */
export interface GitCredentialsPayload {
  credentials: GitCredentialEntry[];
  /** 定向 worker id 列表；空 = 全量下发 */
  targetWorkerIds?: string[];
}

/**
 * set-max-instances 命令负载（对齐 worker SetMaxInstancesPayload，双端字段名逐字一致）。
 * maxInstances = 管理员在 PATCH /workers/:id 设定的并发上限（≥1）。
 */
export interface SetMaxInstancesPayload {
  maxInstances: number;
}

/**
 * update-worker 命令负载（对齐 worker UpdateWorkerCommandPayload，双端字段名逐字一致）。
 * version 仍走 resourceVersion；force=true 跳过 worker 的空闲判定（强制更新）。
 */
export interface UpdateWorkerCommandPayload {
  force?: boolean;
}

/** plugin-check / plugin-update 命令负载。 */
export interface PluginCommandPayload {
  pluginId: string;
}

/**
 * 心跳响应携带的下行命令（T4a）。
 * 设计为通用 commands 数组（复用点：AgentsModule 配置变更重启也走此通道，09 §3.7），
 * 命令仅一次有效：心跳取出即清空，worker 离线期间的命令丢弃（上线后由注册/重拉对齐）。
 */
export interface WorkerCommand {
  type: WorkerCommandType;
  /** 资源版本号：T1/T2 变更时递增，worker 侧据此判断是否需重拉注入 */
  resourceVersion: string;
  /** 命令负载：model-credentials / git-credentials / set-max-instances / update-worker(force) 携带 */
  payload?:
    | ModelCredentialsPayload
    | GitCredentialsPayload
    | SetMaxInstancesPayload
    | PluginCommandPayload
    | UpdateWorkerCommandPayload;
}

/** 原生 setInterval 句柄（不引入 @nestjs/schedule 依赖，等价 @Interval 语义）。 */
type HealthTimer = ReturnType<typeof setInterval>;

/**
 * worker 上报的 agent 策略能力位形状（**全部按 unknown 读**：它是 JSON，形状不可信）。
 */
type AgentPoliciesGateShape = {
  enabled?: unknown;
  names?: unknown;
  stale?: unknown;
};

/**
 * 读 worker 上报的 agent 策略能力位（**形状容错**：任何残缺形状都当"没有"）。
 *
 * ⚠️ 抽出来是因为**判定**（`workerSupportsAgentPolicies`）与**可观测**（陈旧与否）要读
 * 同一个形状：派发侧需要知道「这次放行是靠**本轮**的名字还是靠**上次已知**的名字」
 * （批次 D-3 的留痕），二者必须同源，否则日志会撒谎。
 */
function readAgentPoliciesGate(
  worker: { capabilities?: unknown } | null | undefined,
): AgentPoliciesGateShape | null {
  const caps = (worker?.capabilities ?? {}) as Partial<{
    agentPolicies?: AgentPoliciesGateShape;
  }>;
  const gate = caps.agentPolicies;
  if (!gate || typeof gate !== 'object') {
    return null;
  }
  return gate;
}

/**
 * Todo 14 能力位门（含名称校验，供 Todo 13 dispatch 选用策略 agent 前调用）。
 *
 * 判定式（批次 D-2 修订）：
 * - `enabled === true`（本轮刷新成功）→ 候选名必须在**本轮** `names` 内；
 * - `stale === true`（本轮未刷新、但受管块按批次 D-1 **保留在本地**）→ 候选名必须在
 *   **上次已知**的 `names` 内即放行；
 * - 其余（旧 worker 无 `agentPolicies` 字段 / `enabled:false` 且无 `stale` / 残缺形状）→ false。
 *
 * ⚠️ **为什么陈旧也要放行**（批次 D-2 修的正是这点）：批次 D-1 把「拉取失败 ⇒ 删受管块」
 * 改成「保留受管块」，权限集因此**不再放大**；但能力位门仍把 `enabled:false` 一律判成
 * 「不支持」⇒ 派发时**丢掉 agent 名** ⇒ opencode 跑**引擎默认 agent** ⇒ 角色声明的
 * `permissions[]`（edit deny / bash ask / MCP deny）**对该轮完全不生效** ⇒
 * 「平台声明的权限」与「运行时实际权限」分叉（权限**放大**，fail-open）。
 * 受管块既然还**在本地**，点名该 agent 就会落到**上次已知**的角色权限集上 ⇒
 * 既不收窄也不放大 ⇒ 门必须放行（陈旧与否由派发侧打日志留痕，见批次 D-3）。
 *
 * ⚠️ **不放宽的两处**（防止门变成"什么都能派"）：
 * - `names` 不含候选名 → 放行会点名一个**不存在**的 agent（opencode 报 agent-not-found，
 *   整轮空转）⇒ 仍 false；
 * - 从来没有 `agentPolicies` 字段的旧 worker → 不知它有没有受管块 ⇒ 仍 false
 *   （**不**改成"假定有"，那会让所有旧 worker 的角色 agent 都被点名）。
 */
export function workerSupportsAgentPolicies(
  worker: { capabilities?: unknown } | null | undefined,
  agentName: string,
): boolean {
  const gate = readAgentPoliciesGate(worker);
  if (!gate) {
    return false;
  }
  const names = Array.isArray(gate.names) ? gate.names : [];
  if (!names.includes(agentName)) {
    return false;
  }
  // 本轮刷新成功 → 用本轮清单；本轮未刷新但受管块保留在本地 → 用上次已知清单。
  return gate.enabled === true || gate.stale === true;
}

/**
 * worker 的 agent 策略报告是否**陈旧**（本轮未刷新、受管块保留在本地 ⇒ 该轮跑在
 * **上次已知**的角色权限集上）。
 *
 * ⚠️ 只用于**可观测**（派发侧留痕，批次 D-3）：判定本身在 `workerSupportsAgentPolicies`
 * 里，两者读同一份形状（`readAgentPoliciesGate`）。
 */
export function workerAgentPoliciesStale(
  worker: { capabilities?: unknown } | null | undefined,
): boolean {
  const gate = readAgentPoliciesGate(worker);
  return gate?.stale === true;
}

/**
 * Worker 控制面服务（T7：WorkerRegistry + Heartbeat + Scheduler + LifecycleManager 骨架）。
 *
 * - register：X-Worker-Token 校验由 guard 完成，此处 upsert Worker 行 + tokenHash(bcrypt)
 * - heartbeat：刷新 load + lastHeartbeatAt + status；health=degraded → 降权态（不改变离线判定）
 * - HealthChecker：10s 周期 + 启动自愈，仅更新 `status != offline 且 30s 未心跳` 的行
 * - Scheduler.assignWorker：按 opencodeVersion 能力匹配 + 剩余容量（负载最少）选 worker，
 *   无可用返回 null（D3：调用方报错，不降级 mock）
 * - LifecycleManager：createInstance/abortSession/dispatchPrompt 仅骨架签名，T10 接 WorkerClient
 */
/**
 * 从 Worker.capabilities JSON 读取合法的 maxInstances（正整数）；
 * 缺失/非法类型（非整数、<1、NaN）返回 undefined，由调用方回退默认值或上报值。
 */
function readMaxInstances(caps: unknown): number | undefined {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return undefined;
  }
  const raw = (caps as Record<string, unknown>).maxInstances;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    return undefined;
  }
  return raw;
}

@Injectable()
export class WorkersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkersService.name);
  private healthTimer?: HealthTimer;
  /** 启动宽限定时器：等在线 worker 在 server 重启窗口后先发一次心跳，再开始判离线。 */
  private healthBootTimer?: ReturnType<typeof setTimeout>;
  /** T4a：待下发命令队列（workerId → commands），心跳取出即清空。 */
  private readonly pendingCommands = new Map<string, WorkerCommand[]>();
  /**
   * T9：worker 最近一次心跳上报的 MCP 三态（workerId → entries）。
   * 按 worker 维度保存（区别于 mcp-servers 全局合并展示的 statusByServer），
   * 供 worker 详情接口返回；worker 标记 offline 时同步清理（纯内存态，同 T8c）。
   */
  private readonly workerMcpStatus = new Map<string, McpStatusEntryDto[]>();

  /** P5：心跳 token 校验结果缓存（workerId → 指纹+结果+时间）——避免每 10s 心跳重复
   *  bcrypt（CPU 密集，多 worker 并发/注册风暴时拖垮 DB 连接池，P5 心跳不稳定根因之一）。 */
  private readonly tokenCheckCache = new Map<
    string,
    { tokenHash: string; match: boolean; at: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => McpServersService))
    private readonly mcpServers: McpServersService,
    // C5：解密 ModelCredential.credentialRef 组装 providerKeys（AES-256-GCM，C4 导出）
    private readonly credentialCrypto: CredentialCryptoService,
    // C3：worker 注册上报 capabilities.models 合并入库（upsert 目录 + availability）
    private readonly modelsService: ModelsService,
  ) {}

  /**
   * 启动自愈（架构决策 T7 验收）：先给一个 WORKER_OFFLINE_TIMEOUT_MS 宽限，
   * 再扫描 `status != offline 且 lastHeartbeatAt 超过 30s`（或从未上报）的 worker
   * 标 offline，随后按 10s 周期健康检查。
   *
   * 为什么不在启动瞬间扫描：server 滚动/Recreate 重启窗口可能 >30s，立即扫描会把
   * 仍在线的 worker 误标 offline → 它首个心跳走 offline→online 恢复分支回放
   * reload-config（旧 worker 可能因此重启 serve 打断在途会话）。宽限期内在线 worker
   * 的 10s 心跳会先刷新 lastHeartbeatAt，状态保持 online。
   * 用原生 timer 而非 `@Interval`（@nestjs/schedule 未安装），unref 防阻塞进程退出。
   */
  async onModuleInit(): Promise<void> {
    this.healthBootTimer = setTimeout(() => {
      this.healthBootTimer = undefined;
      void this.markStaleWorkersOffline().catch((err: unknown) =>
        this.logger.error(`健康检查失败: ${err}`),
      );
      this.healthTimer = setInterval(() => {
        void this.markStaleWorkersOffline().catch((err: unknown) =>
          this.logger.error(`健康检查失败: ${err}`),
        );
      }, WORKER_HEARTBEAT_INTERVAL_MS);
      this.healthTimer.unref?.();
    }, WORKER_OFFLINE_TIMEOUT_MS);
    this.healthBootTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.healthBootTimer) {
      clearTimeout(this.healthBootTimer);
      this.healthBootTimer = undefined;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
  }

  /**
   * POST /workers/register：worker 注册（D1 全 push 三通道之注册）。
   * upsert 语义：首次 create（含 tokenHash=bcrypt(token)），重复注册 update 覆盖
   * 版本/能力/负载并刷新心跳（worker 重启换 token 时 tokenHash 同步更新）。
   * 返回 { workerId, heartbeatIntervalMs, serverTime }（worker 侧 T6 依据该协议）。
   */
  async register(workerToken: string, dto: RegisterWorkerDto) {
    const tokenHash = await bcrypt.hash(
      workerToken,
      WORKER_TOKEN_BCRYPT_ROUNDS,
    );
    const now = new Date();
    // 空间归属（M2）：worker 首次注册缺省落默认空间；已有归属不可通过注册变更
    // （跨空间迁移属于管理员受控操作，走后续迁移端点）。
    // 同时读取已有 capabilities：管理员通过 PATCH /workers/:id 写入的 maxInstances
    // 是 DB 权威值，worker 重启注册上报的 env WORKER_MAX_INSTANCES 不得覆盖它。
    const existingWorker = await this.prisma.worker.findUnique({
      where: { id: dto.workerId },
      select: { workspaceId: true, capabilities: true },
    });
    const existingMaxInstances = readMaxInstances(existingWorker?.capabilities);
    // mcpUrl：worker 上报的内置 vteam MCP 地址覆盖（集群外 worker 用它替代
    // seed 的 PLATFORM_MCP_URL 内网名）；合并进 capabilities Json（不新增 DB 列），
    // McpServersService.findAll 按 x-worker-id 读取并覆盖内置 server url 下发。
    // DB 已有管理员配置的 maxInstances 时后置覆盖（DB 权威），否则采用上报值。
    const capabilities = {
      ...(dto.capabilities as unknown as Record<string, unknown>),
      ...(dto.mcpUrl ? { mcpUrl: dto.mcpUrl } : {}),
      ...(existingMaxInstances !== undefined
        ? { maxInstances: existingMaxInstances }
        : {}),
    };
    // worker-self-update Todo 2：上报代码版本归一化后为 undefined（未携带/空串）→ 整键缺席。
    // **缺席语义 = 保留已有值**（不写 null）：旧 worker 不携带 codeVersion，若写 null，
    // 一次旧版 worker 重注册就会把「新版本 worker 刚上报的 SHA」抹成未知。
    const reportedCodeVersion = normalizeReportedCodeVersion(dto.codeVersion);
    // 自更新状态/回滚标志：与 codeVersion 同一套缺席语义（undefined = 本次没上报
    // → 整键缺席，保留已有值）。注意 rolledBack 用 `!== undefined` 而非真值判断：
    // 显式 false 是「我确认没回滚」，与「没说话」必须可区分。
    const reportedUpdateState = normalizeReportedUpdateState(dto.updateState);
    const data = {
      name: dto.name ?? null,
      // T18：落库前归一成 semver 串（worker 已按 T1 上报归一值，这里再收一道：
      // 旧 worker 可能上报原始串 `opencode v2.0.28`）——调度器按版本过滤时
      // 两端格式必须一致，否则 worker 会**静默不可调度**（什么都派不出去、无报错）。
      opencodeVersion: normalizeOpencodeVersion(dto.opencodeVersion),
      capabilities: capabilities as Prisma.InputJsonValue,
      load: dto.load as unknown as Prisma.InputJsonValue,
      // C2：worker 上报默认模型——仅显式提供时更新（旧 worker 不携带时保留已有值，不误清 C8/PATCH 配置）
      ...(dto.defaultModelId !== undefined
        ? { defaultModelId: dto.defaultModelId || null }
        : {}),
      ...(reportedCodeVersion !== undefined
        ? { codeVersion: reportedCodeVersion }
        : {}),
      ...(reportedUpdateState !== undefined
        ? { updateState: reportedUpdateState }
        : {}),
      ...(dto.rolledBack !== undefined ? { rolledBack: dto.rolledBack } : {}),
      status: WORKER_STATUS.ONLINE,
      tokenHash,
      // 控制面派发到本 worker 时用该令牌鉴权（注册令牌明文只存密文，不落明文）。
      dispatchTokenRef: this.credentialCrypto.encrypt(workerToken),
      lastHeartbeatAt: now,
    };
    // C5b（容器重启凭据恢复）：worker 每次 register 都无条件回放全部未吊销凭据。
    // 容器重启后 auth.json 已被 worker 退出时 cleanupAuthJson 删除（明文零留存），
    // 但 DB worker 行 status 可能仍是 ONLINE（心跳 30s 才判 offline，重启注册远早于
    // 该窗口）→ 依赖 `existing.status === OFFLINE` 判断会漏回放 → opencode-go 等
    // 付费模型凭据永不恢复。故此处不再按状态区分，每次启动都回放。
    // 单令牌模式（M4）：X-Worker-Token 若是空间注册令牌，空间由令牌反查得到；
    // 若同时传了 WORKSPACE_ID 必须与令牌空间一致，否则拒绝（防令牌跨空间使用）。
    const tokenWorkspaceId = await resolveWorkspaceByWorkerToken(
      this.prisma as unknown as {
        workspace: { findFirst: (args: unknown) => Promise<unknown> };
      },
      workerToken,
    );
    const requestedWorkspaceId = dto.workspaceId?.trim() || undefined;
    if (
      tokenWorkspaceId &&
      requestedWorkspaceId &&
      tokenWorkspaceId !== requestedWorkspaceId
    ) {
      throw new ConflictException({
        code: WORKER_ERRORS.WORKER_SPACE_MISMATCH,
        message: `空间注册令牌属于空间 ${tokenWorkspaceId}，不能注册到 ${requestedWorkspaceId}`,
      });
    }
    if (
      requestedWorkspaceId &&
      existingWorker &&
      existingWorker.workspaceId !== requestedWorkspaceId
    ) {
      throw new ConflictException({
        code: WORKER_ERRORS.WORKER_WORKSPACE_MISMATCH,
        message: `Worker ${dto.workerId} 已归属空间 ${existingWorker.workspaceId}，不能通过注册变更到 ${requestedWorkspaceId}`,
      });
    }
    const workspaceId =
      tokenWorkspaceId ??
      requestedWorkspaceId ??
      existingWorker?.workspaceId ??
      TENANT_WORKSPACE_ID.DEFAULT;
    // 单令牌模式已由空间令牌完成鉴权与空间判定，不再要求加入码；
    // 只有「全局共享 token + 显式 WORKSPACE_ID」的旧模式才强制 WORKER_JOIN_TOKEN。
    const usesSpaceToken = Boolean(tokenWorkspaceId);
    // M2 加固：非默认空间的 worker 注册必须携带该空间的加入码（防共享 WORKER_TOKEN
    // 持有者自报任意 spaceId 混入他人空间）。默认空间保持单租户向后兼容。
    if (
      !usesSpaceToken &&
      workspaceId !== TENANT_WORKSPACE_ID.DEFAULT &&
      process.env.WORKER_JOIN_TOKEN_ENFORCE !== 'false'
    ) {
      const workspace = await this.prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { workerJoinTokenHash: true },
      });
      const provided = dto.joinToken?.trim() ?? '';
      const providedHash = provided
        ? createHash('sha256').update(provided).digest('hex')
        : '';
      if (
        !workspace?.workerJoinTokenHash ||
        !providedHash ||
        providedHash !== workspace.workerJoinTokenHash
      ) {
        throw new ForbiddenException({
          code: WORKER_ERRORS.WORKER_JOIN_TOKEN_INVALID,
          message: `Worker 注册加入码无效或未配置（空间 ${workspaceId}）；请管理员重新签发并配置 WORKER_JOIN_TOKEN`,
        });
      }
    }
    // 注册后的模型合并 / 凭据回放 / 配置回放全部在该 worker 的空间上下文内执行，
    // 使租户中间件只读写该空间数据（不再全表广播）。
    return runWithTenant({ workspaceId, mode: 'request' }, async () => {
      const worker = await this.prisma.worker.upsert({
        where: { id: dto.workerId },
        create: { id: dto.workerId, ...data },
        update: data,
      });
      // worker 进程重启会让 serve 子进程一起重置，旧的后台 shell 已不存活；
      // 清掉该 worker 会话上残留的 backgroundTasks，避免成员长期显示「后台任务运行中」。
      await this.clearWorkerBackgroundTasks([worker.id]);
      // C3（P2-1 集成验收）：worker 上报 capabilities.models 合并入库——拆解
      // providerID/modelID upsert 目录 + upsert availability。降级（未上报
      // undefined）→ sync 返回 0 不触碰；失败不阻断注册（warn 可观测）。
      try {
        await this.modelsService.syncFromWorkerCapabilities(
          worker.id,
          dto.capabilities?.models,
        );
      } catch (e) {
        this.logger.warn(
          `worker ${worker.id} 模型能力合并入库失败（不阻断注册）: ${e}`,
        );
      }
      // models-credential：重注册（含凭据注入后 serve 重启）意味着 offering 可能已变——
      // 快照只恢复 availability 从不授可见性，此处 best-effort 跑一次 sync 做可见性重收敛
      // （凭据刚下发、worker 刚重报可执行集时，未配前被禁用的行在此回 enable；失败不阻断注册）。
      try {
        await this.modelsService.syncLiveModels();
      } catch (e) {
        this.logger.warn(
          `worker ${worker.id} 注册后可见性重收敛失败（不阻断注册）: ${e}`,
        );
      }
      /**
       * 逐模型能力回填（2026-11-18）：刚入库的新模型 `capabilities` 为空
       * （worker 只上报 id 字符串，上游 `/models` 不返回能力）⇒ 不补的话
       * worker 写 opencode 配置时 `input: ["text"]`，agent 读不了图片。
       *
       * 数据源 models.dev（opencode 生态的权威模型目录，opencode 文档明说能力取自它）。
       * **逐模型**取，绝不做 provider 级拉平（同 provider 内差异很大：
       * commandcode 93 个模型里 73 个支持 image、20 个不支持）。
       *
       * 失败不阻断注册（能力同步是增强）；已自定义能力的行默认不覆盖。
       */
      try {
        /**
         * 只同步**该 worker 上报的 provider**（2026-11-18 修订）。
         *
         * 初版无条件同步全库：dev 日志实测「provider 227 个、命中 8285 个模型」——
         * 一次注册做了 8285 次 UPDATE，且每个 worker 注册都重复做一遍，纯属浪费。
         * 而本次注册刚 upsert 的模型只属于它上报的那几个 provider ⇒ 按 provider 收窄即可，
         * 语义不变（其它 provider 的能力在它们各自的 worker 注册/手动触发时同步）。
         */
        const reportedProviders = [
          ...new Set(
            (dto.capabilities?.models ?? [])
              .map((raw) => (typeof raw === 'string' ? raw.split('/')[0] : ''))
              .filter((p) => p.length > 0),
          ),
        ];
        if (reportedProviders.length > 0) {
          await this.modelsService.syncCapabilitiesFromModelsDev({
            providerIDs: reportedProviders,
          });
        }
      } catch (e) {
        this.logger.warn(
          `worker ${worker.id} 注册后模型能力同步失败（不阻断注册）: ${e}`,
        );
      }
      // C5（R5）：注册后回放全部未吊销凭据。无条件调用（见上方 C5b 说明：容器重启
      // 后 auth.json 已被删除且 DB status 仍 ONLINE，必须每次启动回放）。回放失败
      // （解密错/DB 错）不阻断注册，只打 warn 日志。
      await this.replayModelCredentials(worker.id);
      // 仓库凭证同理由：容器重启后 ~/.keta-git-creds.json 已随 homedir 消失（若容器
      // 重建）或 worker 侧退出清理，注册时一并回放当前活跃 agent 授权凭证。
      await this.replayGitCredentials(worker.id);
      return {
        workerId: worker.id,
        heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
        serverTime: now.toISOString(),
        // DB 权威并发上限（管理员可改；worker 以此为准收敛本地配置）
        maxInstances: readMaxInstances(worker.capabilities) ?? 5,
      };
    });
  }

  /**
   * POST /workers/:id/heartbeat：刷新负载 + 心跳时间 + 状态。
   * health=ok → online；health=degraded → degraded（调度器降权，不改变离线判定）。
   * worker 未注册 → 404 WORKER_NOT_FOUND。
   * F2 M2（MAJOR）：token 比对——guard 已校验共享 token，此处再比对注册时落库的
   * tokenHash（bcrypt），不匹配 → 401（防共享 token 持有者冒充任意已注册 workerId）。
   */
  async heartbeat(id: string, dto: HeartbeatWorkerDto, token?: string) {
    const worker = await this.prisma.worker.findUnique({
      where: { id },
      select: {
        id: true,
        tokenHash: true,
        status: true,
        capabilities: true,
        workspaceId: true,
      },
    });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    if (token && worker.tokenHash) {
      // P5：bcrypt 结果缓存（tokenHash 未变且 TTL 内复用）——worker 每 10s 心跳一次，
      // 免去每次 CPU 密集 bcrypt；token 轮换后 worker 重新注册更新 tokenHash → 指纹失效。
      const cached = this.tokenCheckCache.get(id);
      if (
        cached &&
        cached.tokenHash === worker.tokenHash &&
        Date.now() - cached.at < TOKEN_CHECK_TTL_MS
      ) {
        if (!cached.match) {
          throw new UnauthorizedException({
            code: WORKER_ERRORS.TOKEN_INVALID,
            message: `X-Worker-Token 与 worker ${id} 注册 token 不匹配`,
          });
        }
      } else {
        const match = await bcrypt.compare(token, worker.tokenHash);
        this.tokenCheckCache.set(id, {
          tokenHash: worker.tokenHash,
          match,
          at: Date.now(),
        });
        if (!match) {
          throw new UnauthorizedException({
            code: WORKER_ERRORS.TOKEN_INVALID,
            message: `X-Worker-Token 与 worker ${id} 注册 token 不匹配`,
          });
        }
      }
    }
    // 心跳后续写入/回放在该 worker 的空间上下文内执行（凭据回放只取本空间凭据）。
    return runWithTenant(
      {
        workspaceId: worker.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT,
        mode: 'request',
      },
      async () => {
        const status =
          dto.health === 'degraded'
            ? WORKER_STATUS.DEGRADED
            : WORKER_STATUS.ONLINE;
        // T8c：MCP 三态快照 → 内存状态存储（前端 GET /mcp-servers 合并展示）
        // T9：另按 workerId 关联保存，worker 详情接口返回（前端 worker 详情页展示）
        if (dto.mcpStatus && dto.mcpStatus.length > 0) {
          this.mcpServers.applyHeartbeatStatus(dto.mcpStatus);
          this.workerMcpStatus.set(id, dto.mcpStatus);
        }
        const lastHeartbeatAt = new Date();
        const caps = (worker.capabilities ?? {}) as Partial<{
          maxInstances: number;
        }>;
        const maxInstances = caps.maxInstances ?? 5;
        const rawInstances =
          (dto.load as Partial<{ instances: number }>)?.instances ?? 0;
        let safeInstances = rawInstances;
        if (rawInstances > maxInstances * 3) {
          this.logger.warn(
            `[workers] worker ${id} 上报异常负载 ${rawInstances}/${maxInstances} 已钳制为 ${maxInstances}（疑似计数泄漏）`,
          );
          safeInstances = maxInstances;
        }
        const safeLoad = {
          instances: safeInstances,
        } as unknown as Prisma.InputJsonValue;
        // worker-self-update Todo 2：心跳刷新代码版本，缺席语义同 register（保留已有值）。
        const reportedCodeVersion = normalizeReportedCodeVersion(
          dto.codeVersion,
        );
        const reportedUpdateState = normalizeReportedUpdateState(
          dto.updateState,
        );
        await this.prisma.worker.update({
          where: { id },
          data: {
            load: safeLoad,
            status,
            lastHeartbeatAt,
            ...(reportedCodeVersion !== undefined
              ? { codeVersion: reportedCodeVersion }
              : {}),
            ...(reportedUpdateState !== undefined
              ? { updateState: reportedUpdateState }
              : {}),
            ...(dto.rolledBack !== undefined
              ? { rolledBack: dto.rolledBack }
              : {}),
          },
        });
        // 心跳自愈：worker 上报无任何活跃执行（load=0）时，若 DB 仍有归属该 worker 的
        // running 会话，说明终态事件在 server 重启等窗口丢失；按 30s 静默门槛温和收敛
        // 为 idle（等价补回丢失回传；不判死、不通知），避免聊天页永久显示「会话运行中」。
        if (safeInstances === 0) {
          await this.convergeStaleRunningSessionsForIdleWorker(
            id,
            lastHeartbeatAt,
          );
        }
        // 资源指标落库（worker 指标一期）：可选字段，宽松归一；失败只记 warn，
        // 绝不让一次 DB/脏数据抖动导致心跳失败、在线节点被误判离线。
        if (dto.metrics !== undefined) {
          const normalized = normalizeWorkerMetricsSnapshot(dto.metrics);
          if (normalized) {
            try {
              await this.prisma.workerMetricSample.create({
                data: {
                  workerId: id,
                  workspaceId:
                    worker.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT,
                  scope: normalized.scope,
                  metrics: normalized.metrics as Prisma.InputJsonValue,
                },
              });
            } catch (err) {
              this.logger.warn(
                `worker ${id} 资源指标落库失败（不影响心跳）: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        }
        if (dto.pluginStatus !== undefined) {
          await this.applyPluginStatus(
            id,
            worker.workspaceId ?? TENANT_WORKSPACE_ID.DEFAULT,
            dto.pluginStatus,
            worker.capabilities,
          );
        }
        // C5（R5）：worker 从 offline 恢复上线 → 回放未吊销凭据——补离线期间保存的
        // 凭据（broadcastCommand 只覆盖在线 worker，离线 worker 恢复心跳时此处对齐）。
        // 一直在线的心跳不重复回放（已下发过且 worker 侧幂等覆盖，避免每 10s 重启 serve）。
        // 新状态 status 只可能为 online/degraded（永不等于 offline），仅需判断旧状态。
        if (worker.status === WORKER_STATUS.OFFLINE) {
          await this.replayModelCredentials(id);
          await this.replayGitCredentials(id);
          // 离线期间可能新增/启停插件；恢复在线后重拉一次资源，避免命令广播丢失。
          this.enqueueCommand(id, {
            type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
            resourceVersion: new Date().toISOString(),
          });
        }
        const commands = this.takePendingCommands(id, dto);
        // worker-self-update Todo 2：期望代码版本（server env CODE_VERSION = deploy TAG，
        // 与 pack-worker tarball 同源）。纯信息字段——不下发任何更新语义，更新指令走既有
        // T4a commands 通道（update-worker 入队见 requestUpdate），此处不动 pendingCommands。
        // env 缺省/空串 → undefined → **整字段省略**（未设该 env 的部署不产生「版本不一致」）。
        const expectedVersion = resolveExpectedCodeVersion();
        runtimeMetrics.incCounter(
          'vteam_worker_heartbeats_total',
          'Worker 心跳接收次数（按状态）',
          { outcome: status },
        );
        return {
          workerId: id,
          status,
          lastHeartbeatAt: lastHeartbeatAt.toISOString(),
          // DB 权威并发上限：即使 worker 漏收 set-max-instances 命令，也按此值对齐。
          maxInstances,
          ...(commands.length > 0 ? { commands } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        };
      },
    );
  }

  /**
   * 心跳自愈：worker 当前没有任何活跃执行（load.instances=0）时，编写该 worker 名下的
   * 僵尸 running 会话 → idle。
   *
   * 为什么需要：`session.updated idle` / `task.completed` 是单向事件，server 滚动重启
   * 窗口（或 worker 事件重试耗尽）会把它丢掉；worker 侧执行已结束且 load 已归零，
   * 但 DB status 永远停在 running，前端「会话运行中」不消失，只能等 30min
   * StaleSessionConverger。
   *
   * 安全边界：
   * - 只在 worker 明确上报 load=0 时触发（真正有执行在跑时 load>=1，不误伤长工具等待）；
   * - 只收敛 `lastActivityAt`（为空回退 updatedAt）早于 30s 的会话，避开刚派发的竞态；
   * - 不碰 `busyState='running'`（轮次台账权威，交给 scanIdleSessions）；
   * - 仅 update status→idle，不写 lastTurnOutcome、不判死、不发公告。
   */
  private async convergeStaleRunningSessionsForIdleWorker(
    workerId: string,
    now: Date,
  ): Promise<void> {
    const cutoff = new Date(now.getTime() - 30_000);
    try {
      const rows = await this.prisma.session.findMany({
        where: {
          workerId,
          status: SESSION_STATUS.running,
          busyState: { not: SESSION_STATUS.running },
          OR: [
            { lastActivityAt: { lt: cutoff } },
            { lastActivityAt: null, updatedAt: { lt: cutoff } },
          ],
        },
        select: { id: true },
        take: 100,
      });
      if (!Array.isArray(rows) || rows.length === 0) return;
      const ids = rows.map((r: { id: string }) => r.id);
      const res = await this.prisma.session.updateMany({
        where: {
          id: { in: ids },
          status: SESSION_STATUS.running,
          busyState: { not: SESSION_STATUS.running },
        },
        data: { status: SESSION_STATUS.idle },
      });
      if (res && res.count > 0) {
        this.logger.log(
          `[workers] 心跳自愈：worker ${workerId} 无活跃执行(load=0)，收敛 ${res.count} 条僵尸 running 会话 → idle：${ids.join(', ')}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `worker ${workerId} 心跳自愈收敛失败（不影响心跳）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** 插件状态按完整快照对账；跨空间 id 忽略，可空字段显式清空。 */
  private async applyPluginStatus(
    workerId: string,
    workspaceId: string,
    states: NonNullable<HeartbeatWorkerDto['pluginStatus']>,
    capabilities: unknown,
  ): Promise<void> {
    if (states.length > 500) return;
    const engine = (capabilities as { engine?: unknown } | null)?.engine;
    if (engine === 'dsh') return;

    const latestById = new Map(states.map((state) => [state.pluginId, state]));
    const ids = [...latestById.keys()];
    const valid =
      ids.length > 0
        ? await this.prisma.plugin.findMany({
            where: { id: { in: ids }, workspaceId },
            select: { id: true },
          })
        : [];
    const validIds = new Set(valid.map((row) => row.id));
    const accepted = [...latestById.values()].filter((state) =>
      validIds.has(state.pluginId),
    );
    const acceptedIds = accepted.map((state) => state.pluginId);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.pluginWorkerState.deleteMany({
        where: {
          workerId,
          ...(acceptedIds.length > 0
            ? { pluginId: { notIn: acceptedIds } }
            : {}),
        },
      }),
      ...accepted.map((state) =>
        this.prisma.pluginWorkerState.upsert({
          where: {
            pluginId_workerId: { pluginId: state.pluginId, workerId },
          },
          create: {
            pluginId: state.pluginId,
            workerId,
            status: state.status,
            installedVersion: state.installedVersion ?? null,
            latestVersion: state.latestVersion ?? null,
            updateAvailable: state.updateAvailable ?? null,
            error: state.error ?? null,
            lastSyncAt: now,
          },
          update: {
            status: state.status,
            installedVersion: state.installedVersion ?? null,
            latestVersion: state.latestVersion ?? null,
            updateAvailable: state.updateAvailable ?? null,
            error: state.error ?? null,
            lastSyncAt: now,
          },
        }),
      ),
    ]);
  }

  /**
   * 过滤出归属于指定空间的 workerId（定向下发鉴权用：拒绝把凭据发到别的空间的节点）。
   */
  private async filterWorkerIdsByWorkspace(
    ids: string[],
    workspaceId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.worker.findMany({
      where: { id: { in: ids }, workspaceId },
      select: { id: true },
    });
    const allowed = new Set(rows.map((r) => r.id));
    return ids.filter((id) => allowed.has(id));
  }

  /**
   * T4a：入队下行命令（pull 模型）。资源变更方（T1/T2 POST/PATCH 后）调用，
   * 该 worker 下一次心跳时携带并清空（命令一次有效）。worker 离线期间入队
   * 的命令在心跳恢复时照常下发；未注册的 workerId 入队不报错（上线后生效）。
   */
  enqueueCommand(workerId: string, command: WorkerCommand): void {
    const existing = this.pendingCommands.get(workerId) ?? [];
    existing.push(command);
    this.pendingCommands.set(workerId, existing);
  }

  /**
   * T4a 心跳下发：取出该 worker 的全部待下发命令并清空（命令一次有效）。
   *
   * worker-self-update Todo 3：**仅**在取出前执行 update-worker 的收敛判断
   * （见 {@link convergePendingUpdateCommand}）——收敛只影响 update-worker 一种 kind，
   * 其余 kind 的入队/下发/清空语义逐字保持 T4a 现状（回归由 T4a 既有 spec 守卫）。
   */
  private takePendingCommands(
    workerId: string,
    dto: HeartbeatWorkerDto,
  ): WorkerCommand[] {
    this.convergePendingUpdateCommand(workerId, dto);
    const commands = this.pendingCommands.get(workerId) ?? [];
    if (commands.length > 0) {
      this.pendingCommands.delete(workerId);
    }
    return commands;
  }

  /**
   * worker-self-update Todo 3：pending update-worker 指令的**收敛规则**（下发前结算）。
   *
   * 命令一次有效，但「取出」不等于「执行完毕」——worker 取出后要下载、校验、覆盖、
   * 重启（中途还要等空闲）。若它停在半路而 UI 再点一次【更新】，就会下发第二条
   * 重复指令；反之若更新已完成而指令还留着（重启窗口内心跳没赶上），反复重放一个
   * 已完成的更新毫无意义。故在下发前按**本次心跳的实际上报**结算：
   *   1. codeVersion 与期望版本对齐 → 已是新码，清掉（别让它再执行一遍）；
   *   2. updateState=rolledback 或 rolledBack=true → 自动回滚已生效，清掉（否则
   *      下一轮心跳又把这条指令喂回去，worker 陷入「更新→回滚→再更新」死循环）；
   *   3. 其余（未上报 / 仍不一致 / 下载中）→ 原样保留，其它 kind 的命令一概不动。
   *
   * 只看本次上报、不回查库里的旧 codeVersion：心跳没说 = 「这次我不知道」，
   * 不是「我已经是新版本了」——宁可让指令多留一轮，也不错清。
   */
  private convergePendingUpdateCommand(
    workerId: string,
    dto: HeartbeatWorkerDto,
  ): void {
    const pending = this.pendingCommands.get(workerId);
    if (
      !pending ||
      !pending.some((c) => c.type === WORKER_COMMAND_TYPES.UPDATE_WORKER)
    ) {
      return;
    }
    const expectedVersion = resolveExpectedCodeVersion();
    const reported = normalizeReportedCodeVersion(dto.codeVersion);
    const rolledBack =
      dto.rolledBack === true ||
      normalizeReportedUpdateState(dto.updateState) ===
        WORKER_UPDATE_STATES.ROLLEDBACK;
    if (!rolledBack && !isCodeVersionAligned(reported, expectedVersion)) {
      return;
    }
    const remaining = pending.filter(
      (c) => c.type !== WORKER_COMMAND_TYPES.UPDATE_WORKER,
    );
    if (remaining.length === 0) {
      this.pendingCommands.delete(workerId);
    } else {
      this.pendingCommands.set(workerId, remaining);
    }
    this.logger.log(
      `worker ${workerId} update 指令收敛清除（${
        rolledBack
          ? `已回滚 ${dto.updateState ?? 'rolledBack=true'}`
          : `版本已对齐 ${reported}`
      }），保留其它命令 ${remaining.length} 条`,
    );
  }

  /** 该 worker 已排队的 update-worker 命令（幂等判定用），无则 undefined。 */
  private findPendingUpdateCommand(
    workerId: string,
  ): WorkerCommand | undefined {
    return this.pendingCommands
      .get(workerId)
      ?.find((c) => c.type === WORKER_COMMAND_TYPES.UPDATE_WORKER);
  }

  /**
   * F1 MAJOR 修复：资源（skills/tools/mcp-servers）变更后的**广播**入口。
   * enqueueCommand 是精确 workerId 语义（不支持 '*' 通配），本方法为上层提供
   * 全量广播：查询全部在线 worker（status != offline）逐个入队——离线 worker 跳过
   * （恢复上线后由注册/心跳对齐注入，09 §3.7），与 assignWorker 的候选集语义一致。
   * 返回收到命令的 worker 数（调试/测试用；无在线 worker 时静默返回 0，不报错）。
   */
  async broadcastCommand(command: WorkerCommand): Promise<number> {
    const ctx = getTenantContext();
    const online = await this.prisma.worker.findMany({
      where: {
        status: { not: WORKER_STATUS.OFFLINE },
        // 有租户上下文（请求链路）时只广播本空间节点；无上下文（启动期/定时任务）
        // 保持历史全量语义，由调用方自行保证用途安全。
        ...(ctx ? { workspaceId: ctx.workspaceId } : {}),
      },
      select: { id: true },
    });
    for (const worker of online) {
      this.enqueueCommand(worker.id, command);
    }
    return online.length;
  }

  /**
   * C5：模型凭据下发（唯一化分发入口）。
   * - targetWorkerIds 非空 → 定向：enqueueCommand 逐个精确下发（精确 workerId 语义）；
   * - 空 → 全量：broadcastCommand 原样广播（不改 broadcastCommand 签名，空=全量无需过滤）。
   * - providerConfigs（C6）：opencode.json provider 段全量状态，随 payload 透传
   *   （undefined = 不触碰配置，向后兼容）。
   * - revokedProviderIDs（v2）：已吊销凭据的 providerID 全量清单，随 payload 透传
   *   （空数组 = 明确无吊销；worker 据此删除 serve credential store 对应行）。
   * 返回下发目标 worker 数（定向=targetWorkerIds.length，全量=在线 worker 数）。
   * token 只经下行命令明文传输（心跳取出即清空），不落本服务日志。
   */
  async dispatchModelCredentials(
    providerKeys: ModelCredentialEntry[],
    targetWorkerIds?: string[],
    providerConfigs?: Record<string, ModelProviderConfigEntry>,
    revokedProviderIDs?: string[],
  ): Promise<number> {
    const command: WorkerCommand = {
      type: WORKER_COMMAND_TYPES.MODEL_CREDENTIALS,
      resourceVersion: 'model-credentials',
      payload: {
        providerKeys,
        ...(providerConfigs !== undefined ? { providerConfigs } : {}),
        ...(revokedProviderIDs !== undefined ? { revokedProviderIDs } : {}),
        ...(targetWorkerIds && targetWorkerIds.length > 0
          ? { targetWorkerIds }
          : {}),
      },
    };
    if (targetWorkerIds && targetWorkerIds.length > 0) {
      const ctx = getTenantContext();
      const ids = ctx
        ? await this.filterWorkerIdsByWorkspace(
            targetWorkerIds,
            ctx.workspaceId,
          )
        : targetWorkerIds;
      for (const id of ids) {
        this.enqueueCommand(id, command);
      }
      return ids.length;
    }
    return this.broadcastCommand(command);
  }

  /**
   * C5（R5）：回放全部未吊销凭据到指定 worker（注册/重注册后调用）。
   * 查 ModelCredential revokedAt=null 行 → decrypt credentialRef 组装 providerKeys →
   * enqueueCommand 下发（该 worker 下一次心跳携带并清空）。
   * C6：一并携带 opencode.json provider 段全量状态（providerConfigs 查询失败时
   * 降级 undefined = 不触碰配置，不阻断凭据回放）。
   * 无未吊销凭据且无 provider 配置 → 静默跳过；解密/查询失败 → warn 不阻断
   * （worker 仍可注册成功）。
   */
  private async replayModelCredentials(workerId: string): Promise<void> {
    try {
      // 一次查全量行：未吊销 → providerKeys；已吊销 → revokedProviderIDs
      // （worker 重启期间发生的吊销也要在回放时补删 serve credential store 对应行）。
      const rows = await this.prisma.modelCredential.findMany({
        select: { providerID: true, credentialRef: true, revokedAt: true },
      });
      const active = rows.filter((row) => !row.revokedAt);
      const revokedProviderIDs = rows
        .filter((row) => !!row.revokedAt)
        .map((row) => row.providerID);
      let providerConfigs: Record<string, ModelProviderConfigEntry> | undefined;
      try {
        providerConfigs = await this.modelsService.getLocalProviderConfigs();
      } catch (err) {
        this.logger.warn(
          `模型 provider 配置查询失败（回放降级为仅凭据，不触碰配置）: ${(err as Error).message}`,
        );
      }
      if (
        active.length === 0 &&
        revokedProviderIDs.length === 0 &&
        (providerConfigs === undefined ||
          Object.keys(providerConfigs).length === 0)
      ) {
        return;
      }
      const providerKeys = active.map((row) => ({
        providerID: row.providerID,
        key: this.credentialCrypto.decrypt(row.credentialRef),
      }));
      this.enqueueCommand(workerId, {
        type: WORKER_COMMAND_TYPES.MODEL_CREDENTIALS,
        resourceVersion: 'model-credentials',
        payload: {
          providerKeys,
          ...(providerConfigs !== undefined ? { providerConfigs } : {}),
          ...(revokedProviderIDs.length > 0 ? { revokedProviderIDs } : {}),
        },
      });
      this.logger.log(
        `模型凭据回放：worker=${workerId} providerKeys=${providerKeys.map((k) => k.providerID).join(', ')} providerConfigs=[${providerConfigs ? Object.keys(providerConfigs).join(', ') : '(不触碰)'}] revoked=[${revokedProviderIDs.join(', ') || '无'}]`,
      );
    } catch (err) {
      this.logger.warn(
        `模型凭据回放失败（不阻断注册）: worker=${workerId} ${(err as Error).message}`,
      );
    }
  }

  /**
   * 按空间回放模型凭据到该空间全部节点（迁移后/资源变更后调用）。
   * 在目标空间租户上下文内查凭据与节点，保证不会把 A 空间的 key 下发给 B 空间。
   */
  async replayModelCredentialsToWorkspace(
    workspaceId: string,
  ): Promise<number> {
    return runWithTenant({ workspaceId, mode: 'request' }, async () => {
      const workers = await this.prisma.worker.findMany({
        where: { workspaceId },
        select: { id: true },
      });
      for (const w of workers) {
        await this.replayModelCredentials(w.id);
      }
      return workers.length;
    });
  }

  /**
   * 仓库凭证下发（唯一化分发入口，凭证面=worker 级）。
   * - 授权口径：静态配置（Agent 模板绑定的未吊销 GitRepoGrant，直连未吊销 GitRepo），
   *   与团队任务生命周期无关——仓库授权创建时团队可能尚无当前任务，任务完成/归档后
   *   授权依然有效，故不得按团队当前任务状态过滤；
   * - 收集全部被授权且未吊销的 repoUrl 集合 → 过滤未吊销 GitCredential →
   *   解密 key 明文打包 GitCredentialsPayload → 对每个目标 worker enqueueCommand
   *   （**查库 orderBy repoUrl asc 保证幂等对比稳定**）；
   * - 目标 worker：targetWorkerIds 非空 → 定向；空 → 在线 worker（status != offline）；
   * - 返回下发目标 worker 数。key 明文只进命令 payload 内存，不落本服务日志。
   */
  async dispatchGitCredentials(targetWorkerIds?: string[]): Promise<number> {
    let workerIds: string[];
    if (targetWorkerIds && targetWorkerIds.length > 0) {
      workerIds = [...targetWorkerIds];
    } else {
      const online = await this.prisma.worker.findMany({
        where: { status: { not: WORKER_STATUS.OFFLINE } },
        select: { id: true },
      });
      workerIds = online.map((w) => w.id);
    }
    if (workerIds.length === 0) {
      return 0;
    }
    const repoUrls = await this.resolveAuthorizedRepoUrls();
    const credentials = await this.buildGitCredentialsPayload(repoUrls);
    if (credentials === null) {
      // 从未配置任何 git 凭证 → 无命令可下发（对齐模型凭据「无未吊销凭据跳过」语义）
      return 0;
    }
    const command: WorkerCommand = {
      type: WORKER_COMMAND_TYPES.GIT_CREDENTIALS,
      resourceVersion: 'git-credentials',
      payload: {
        credentials,
        ...(targetWorkerIds && targetWorkerIds.length > 0
          ? { targetWorkerIds }
          : {}),
      },
    };
    for (const id of workerIds) {
      this.enqueueCommand(id, command);
    }
    this.logger.log(
      `git 凭证下发：worker=${workerIds.length} 个 credentials=${credentials.length}`,
    );
    return workerIds.length;
  }

  /**
   * 仓库凭证回放（注册/重注册、offline→online 心跳恢复时调用，仿 replayModelCredentials）。
   * 定向到单个 worker 复用 dispatchGitCredentials 的静态授权打包逻辑；
   * 失败不阻断注册/心跳，只打 warn。
   */
  async replayGitCredentials(workerId: string): Promise<void> {
    try {
      await this.dispatchGitCredentials([workerId]);
    } catch (err) {
      this.logger.warn(
        `git 凭证回放失败（不阻断）: worker=${workerId} ${(err as Error).message}`,
      );
    }
  }

  /**
   * 授权仓库解析（dispatch/replay 复用，凭证池分离后）：
   * ① 全部未吊销 GitRepoGrant（静态授权，不查团队/任务状态）→ repoId → 最高权限映射；
   * ② GitRepo(repoId→repoUrl，仅未吊销）转换为 repoUrl→permission，供 build 阶段按 repoUrl 过滤。
   * 返回空 Map → 无任何授权仓库（打包结果为 credentials=[]，仍下发清 worker 侧条目）。
   */
  private async resolveAuthorizedRepoUrls(): Promise<Map<string, string>> {
    const grants = await this.prisma.gitRepoGrant.findMany({
      where: { revokedAt: null },
      select: { repoId: true, permission: true },
    });
    // 同一仓库多 agent 授权时取最高权限（write > read）
    const permByRepoId = new Map<string, string>();
    for (const g of grants as any[]) {
      const current = permByRepoId.get(g.repoId);
      if (g.permission === 'write' || !current) {
        permByRepoId.set(g.repoId, g.permission);
      }
    }
    if (permByRepoId.size === 0) return new Map();
    const repoIds = Array.from(permByRepoId.keys());
    const repos = await (this.prisma as any).gitRepo.findMany({
      where: { id: { in: repoIds }, revokedAt: null },
      select: { id: true, repoUrl: true },
    });
    const permByRepoUrl = new Map<string, string>();
    for (const r of repos as any[]) {
      const perm = permByRepoId.get(r.id);
      if (perm) permByRepoUrl.set(r.repoUrl, perm);
    }
    return permByRepoUrl;
  }

  /**
   * 仓库凭证 → 解密打包（orderBy repoUrl asc 幂等；内存过滤到授权集合，凭证池分离后改为 Repo→Credential join）。
   * 返回 null 表示从未配置任何仓库（调用方跳过下发）；返回空数组表示有仓库但全部已吊销/无授权（下发空 payload 清 worker 侧条目）。
   * key 明文仅存在于返回数组（进命令 payload），不落日志。
   */
  private async buildGitCredentialsPayload(
    repoPerm: Map<string, string>,
  ): Promise<GitCredentialEntry[] | null> {
    const totalCount = await (this.prisma as any).gitRepo.count();
    if (totalCount === 0) {
      return null;
    }
    const repos = await (this.prisma as any).gitRepo.findMany({
      where: { revokedAt: null },
      orderBy: [{ repoUrl: 'asc' }],
      select: { repoUrl: true, credentialId: true },
    });
    if (repos.length === 0) return [];
    const credentialIds = [
      ...new Set((repos as any[]).map((r: any) => r.credentialId)),
    ];
    const credentials = await this.prisma.gitCredential.findMany({
      where: { id: { in: credentialIds }, revokedAt: null },
      select: {
        id: true,
        authType: true,
        credentialRef: true,
        fingerprint: true,
      },
    });
    const credById = new Map((credentials as any[]).map((c) => [c.id, c]));
    const result: GitCredentialEntry[] = [];
    for (const r of repos as any[]) {
      if (!repoPerm.has(r.repoUrl)) continue;
      const cred = credById.get(r.credentialId);
      if (!cred) continue;
      result.push({
        repoUrl: r.repoUrl,
        authType: cred.authType,
        key: this.credentialCrypto.decrypt(cred.credentialRef),
        fingerprint: cred.fingerprint,
        permission: repoPerm.get(r.repoUrl),
      });
    }
    return result;
  }

  /**
   * HealthChecker 核心：仅更新过期的行（`status != offline AND (lastHeartbeatAt IS NULL
   * OR lastHeartbeatAt < now-30s)`），不批量全扫。返回被标记 offline 的 worker 数。
   * 10s 周期 × 3 = 30s（09 篇 §5.3）。
   * T9：先查过期 worker 列表，标记 offline 后同步清理其 workerMcpStatus 内存态
   * （离线 worker 的详情页 MCP 状态不保留陈旧数据）。
   */
  async markStaleWorkersOffline(): Promise<number> {
    const cutoff = new Date(Date.now() - WORKER_OFFLINE_TIMEOUT_MS);
    const where: Prisma.WorkerWhereInput = {
      status: { not: WORKER_STATUS.OFFLINE },
      OR: [{ lastHeartbeatAt: null }, { lastHeartbeatAt: { lt: cutoff } }],
    };
    const stale = await this.prisma.worker.findMany({
      where,
      select: { id: true },
    });
    if (stale.length === 0) {
      return 0;
    }
    const result = await this.prisma.worker.updateMany({
      where,
      data: { status: WORKER_STATUS.OFFLINE },
    });
    for (const worker of stale) {
      this.workerMcpStatus.delete(worker.id);
    }
    await this.clearWorkerBackgroundTasks(stale.map((w) => w.id));
    if (result.count > 0) {
      runtimeMetrics.incCounter(
        'vteam_worker_offline_total',
        'Worker 因心跳超时被标记离线的次数',
        { reason: 'heartbeat_timeout' },
        result.count,
      );
      this.logger.log(
        `健康检查：${result.count} 个 worker 心跳超时标记 offline`,
      );
    }
    return result.count;
  }

  /** best-effort 清空指定 worker 会话上的后台 shell 状态（worker 重启/离线时已不存在）。 */
  private async clearWorkerBackgroundTasks(workerIds: string[]): Promise<void> {
    if (workerIds.length === 0) return;
    try {
      await this.prisma.session.updateMany({
        where: { workerId: { in: workerIds } },
        data: { backgroundTasks: [] },
      });
    } catch (err) {
      this.logger.warn(
        `[workers] 清理后台任务状态失败（workers=${workerIds.join(',')}）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Scheduler：按能力匹配 + 负载最少选 worker（D3：无可用返回 null，调用方报错）。
   * - 候选：status != offline（online 优先，degraded 降权排后）
   * - 匹配：opencodeVersion 精确匹配（req.opencodeVersion 提供时）+ 剩余容量 >= 需求槽位
   * - 排序：online 优先；同状态内剩余容量（maxInstances - instances）降序 → 负载最少者优先
   * - 置顶：req.preferredWorkerId 只是**候选内偏好**，只在通过上面全部四道过滤时生效，
   *   未命中一律回退 ranked[0] 并 warn，绝不 throw（见下方 pin 分支注释）。
   */
  async assignWorker(req: AssignmentRequirement = {}): Promise<string | null> {
    const need = Math.max(1, req.instances ?? 1);
    // M2：候选池按空间收敛——本空间节点 + 系统空间共享节点（共享节点只跑系统凭据任务，
    // 具体可用性仍由 matchesModelRequirement 等既有过滤决定）；无上下文（定时/内部）
    // 保持历史全量语义。
    const ctx = getTenantContext();
    const candidates = await this.prisma.worker.findMany({
      where: {
        status: { not: WORKER_STATUS.OFFLINE },
        ...(ctx
          ? {
              OR: [
                { workspaceId: ctx.workspaceId },
                { workspaceId: TENANT_WORKSPACE_ID.SYSTEM },
              ],
            }
          : {}),
      },
      // C7：附带模型可用性（modelAvailabilities → 每个 enabled 模型），供 modelId 过滤；
      // availability 无行（该 worker 从未上报）→ 降级不受过滤约束。
      // model 需带回 providerID/modelID：availability.modelId 是 models 主键（md_），
      // 模型过滤按 `providerID/modelID` 拼接匹配（见 matchesModelRequirement）。
      include: {
        modelAvailabilities: {
          include: {
            model: {
              select: { enabled: true, providerID: true, modelID: true },
            },
          },
        },
      },
    });
    const ranked = candidates
      .map((w) => ({ worker: w, capacity: this.remainingCapacity(w) }))
      // 防御式双保险：DB where 已过滤 offline，此处再兜底（单测 mock 不执行 where）
      .filter((x) => x.worker.status !== WORKER_STATUS.OFFLINE)
      .filter((x) => x.capacity >= need)
      .filter((x) => {
        // P6：引擎维度只在**需求显式指定**时生效（默认不指定 = 接受任意引擎，
        // 与今日行为逐字节一致——分派侧当前只传 modelId/preferredWorkerId）。
        const workerEngine = readWorkerEngine(x.worker.capabilities);
        if (req.engine !== undefined && workerEngine !== req.engine)
          return false;
        // dsh worker 不参与 opencode 版本比对：它的 opencodeVersion 是占位串
        // （`dsh-<ver>`），拿去比必然不等 ⇒ dsh worker 永远不可调度（静默停摆）。
        if (workerEngine !== 'opencode') return true;
        if (!req.opencodeVersion) return true;
        // 两侧都归一后再比（双写自 worker 的 normalizeOpencodeVersion）：
        // worker 上报 `2.0.28`，需求可能写成 `opencode v2.0.28`——精确串相等会
        // 匹配不上 ⇒ worker 变不可调度 ⇒ **静默的总停摆**（什么都不派发、无报错）。
        return isSameOpencodeVersion(
          x.worker.opencodeVersion,
          req.opencodeVersion,
        );
      })
      .filter((x) => this.matchesModelRequirement(x.worker, req.modelId))
      .sort((a, b) => {
        const aOnline = a.worker.status === WORKER_STATUS.ONLINE ? 1 : 0;
        const bOnline = b.worker.status === WORKER_STATUS.ONLINE ? 1 : 0;
        if (aOnline !== bOnline) return bOnline - aOnline;
        return b.capacity - a.capacity;
      });
    const fallbackId = ranked[0]?.worker.id ?? null;
    if (!req.preferredWorkerId) {
      return fallbackId;
    }
    // 置顶分支：偏好只在四道过滤全过的候选集内生效，未命中软回退，绝不 throw。
    const pinned = ranked.find((x) => x.worker.id === req.preferredWorkerId);
    if (!pinned) {
      // DB where 已排除 offline，故「行缺失」与「offline」在候选集里不可区分，不谎称两种原因。
      const raw = candidates.find((w) => w.id === req.preferredWorkerId);
      const reason = raw
        ? `未通过既有过滤（status=${raw.status} 容量=${this.remainingCapacity(raw)}/${need} opencodeVersion=${raw.opencodeVersion} modelId=${req.modelId ?? '-'}）`
        : '不在候选集中（行缺失或已 offline，二者不可区分）';
      this.logger.warn(
        `assignWorker 首选 worker ${req.preferredWorkerId} 未命中：${reason}；回退自动调度 ${fallbackId ?? 'null'}`,
      );
      return fallbackId;
    }
    // B1（置顶专属附加条件，不改全局语义）：matchesModelRequirement 对「从未上报模型能力」
    // 的 worker 返回 true（avail.length===0 ⇒ true，过渡期兼容契约）。自动调度下这无害，
    // 但置顶会把它变成确定性选择，静默击穿已发布的模型可用性保证（失败推迟到 opencode serve
    // 运行期），故仅在置顶分支内附加该条件并回退。
    // 注意：某 worker defaultModelId === modelId 但 availabilities 为空时，过滤④会放行而 B1 会拒
    // —— 这是**有意**的；回退后 ranked[0] 仍可能选回它，不要当 bug 修。
    if (req.modelId && (pinned.worker.modelAvailabilities ?? []).length === 0) {
      this.logger.warn(
        `assignWorker 首选 worker ${pinned.worker.id} 命中候选但从未上报模型能力（modelAvailabilities 为空），modelId=${req.modelId} 下按 B1 视为未命中；回退自动调度 ${fallbackId ?? 'null'}`,
      );
      return fallbackId;
    }
    if (pinned.worker.status === WORKER_STATUS.DEGRADED) {
      // 四道过滤只挡 offline，degraded 会通过全部过滤并绕过 online 优先排序——需被告知。
      this.logger.warn(
        `assignWorker 首选 worker ${pinned.worker.id} 状态为 degraded，仍按置顶选用（已绕过 online 优先排序）`,
      );
    }
    return pinned.worker.id;
  }

  /**
   * C7：worker 是否满足模型过滤（assignWorker 候选筛选）。
   * - modelId 省略/空 → 不过滤（回归现状：未配模型 agent 可调度任意 worker）
   * - worker.defaultModelId === modelId → 通过（默认模型匹配）
   * - availability 无行（该 worker 从未上报模型能力）→ 通过（过渡期兼容降级）
   * - 已上报：availability 关联 Model 的 `providerID/modelID` 与 modelId 一致且 enabled → 通过
   *   （availability.modelId 是 models 表 md_ 主键，不可直接比对，须经关联 model 拼接 provider/model）
   */
  private matchesModelRequirement(
    worker: {
      defaultModelId: string | null;
      modelAvailabilities?: Array<{
        modelId: string;
        model?: { enabled: boolean; providerID?: string; modelID?: string };
      }>;
    },
    modelId: string | undefined,
  ): boolean {
    if (!modelId) {
      return true;
    }
    if (worker.defaultModelId === modelId) {
      return true;
    }
    const avail = worker.modelAvailabilities ?? [];
    if (avail.length === 0) {
      return true;
    }
    // modelId 允许两种形态：`md_` 主键（agents.defaultModelId 的实际形态，模型选择器
    // 写入的就是它）与 `provider/model` 引用——只认后者时，一旦给 agent 设了默认模型，
    // 派发就会因永不匹配而报「无可用 worker」。
    return avail.some(
      (a) =>
        a.model?.enabled !== false &&
        (a.modelId === modelId ||
          `${a.model?.providerID}/${a.model?.modelID}` === modelId),
    );
  }

  /**
   * GET /workers：worker 列表（不含 tokenHash——敏感字段只存库不返回）。
   *
   * capabilities 是含 `models`（生产实测 7523 条、单行 ~255KB）的大 JSON。两个约束同时成立：
   *
   * 1) **不能整列 select**：ORDER BY registered_at 无索引 → 必然 filesort，把 255KB 大列
   *    拽进排序缓冲区会触发 MySQL error 1038 'Out of sort memory'（b000ac6 的原始故障）。
   * 2) **仅去掉大列还不够**：MySQL filesort 的行宽按**表的行宽上限**估算，与 SELECT 投影
   *    无关 —— 实测 sort_buffer_size=64KB 时，即使只投影 `id + JSON_EXTRACT(...)`，
   *    带 ORDER BY 仍报 1038；而同一查询去掉 ORDER BY 立刻成功。所以必须**同时消除
   *    filesort**，否则「只取摘要」仍是假安全。
   *
   * 因此改为两层结构：内层用主键索引扫（`ORDER BY id` 走 PRIMARY，无 filesort）**物化**
   * 出窄行投影（id + 摘要标量 + registered_at），外层再对这已物化的窄派生表排序。
   * 排序语义（registered_at DESC）与详情/分页完全一致，大 JSON 全程不进入排序缓冲区。
   * 内层 `LIMIT 1000000` 是**强制物化的优化器护栏**：缺它时优化器会把外层 ORDER BY 下推、
   * 重新退化成对大表 filesort（实测复现 1038）。
   *
   * 实测（sort_buffer_size=64KB，生产同款 255KB 行）：旧写法 1038；本写法返回
   * maxInstances=5 / skills=1 / tools=8，与详情接口一致。
   *
   * 兼容性：JSON_EXTRACT 为 MySQL 专有；SQLite 回退（schema 注释中的 dev 模式）或引擎
   * 不支持时由 catch 降级为「不含 capabilities 的常规查询」——卡片显示「未上报」而非
   * 误导性的 0，功能不中断。
   */
  async findAll() {
    try {
      // M2：原生 SQL 不走 Prisma 中间件，必须显式按空间过滤——
      // 列表返回「本空间节点 + 系统空间共享节点」（无上下文 = 内部/启动期，保持全量）。
      const tenant = getTenantContext();
      const scopeFilter = tenant ? 'WHERE workspace_id IN (?, ?)' : '';
      const scopeParams = tenant
        ? [tenant.workspaceId, TENANT_WORKSPACE_ID.SYSTEM]
        : [];
      const rows = await this.prisma.$queryRawUnsafe<
        Array<{
          id: string;
          workspaceId: string;
          name: string | null;
          opencodeVersion: string;
          load: unknown;
          status: string;
          lastHeartbeatAt: Date | null;
          registeredAt: Date;
          defaultModelId: string | null;
          codeVersion: string | null;
          updateState: string | null;
          rolledBack: unknown;
          maxInstances: unknown;
          skills: unknown;
          tools: unknown;
          engine: unknown;
          engineCapabilities: unknown;
          capModels: unknown;
        }>
      >(
        `SELECT t.id, t.workspaceId, t.name, t.opencodeVersion, t.\`load\`, t.status,
                t.lastHeartbeatAt, t.registeredAt, t.defaultModelId,
                t.codeVersion, t.updateState, t.rolledBack,
                t.maxInstances, t.skills, t.tools, t.engine, t.engineCapabilities, t.capModels
           FROM (
             SELECT id, workspace_id AS workspaceId, name, opencode_version AS opencodeVersion, \`load\`, status,
                    last_heartbeat_at AS lastHeartbeatAt, registered_at AS registeredAt,
                    default_model_id AS defaultModelId,
                    code_version AS codeVersion, update_state AS updateState,
                    rolled_back AS rolledBack,
                    JSON_EXTRACT(capabilities, '$.maxInstances') AS maxInstances,
                    JSON_EXTRACT(capabilities, '$.skills') AS skills,
                    JSON_EXTRACT(capabilities, '$.tools') AS tools,
                    JSON_EXTRACT(capabilities, '$.engine') AS engine,
                    JSON_EXTRACT(capabilities, '$.engineCapabilities') AS engineCapabilities,
                    JSON_EXTRACT(capabilities, '$.models') AS capModels
               FROM workers
              ${scopeFilter}
              ORDER BY id
              LIMIT 1000000
           ) AS t
          ORDER BY t.registeredAt DESC`,
        ...scopeParams,
      );
      return rows.map((row) =>
        this.toWorkerView({
          ...row,
          // load 为 Json 列：驱动可能回 string（未解析），统一归一化为对象
          load: this.jsonToObject(row.load),
          // 摘要重建为 capabilities 轻量对象：结构与详情一致（仅缺 models/port/baseUrl），
          // 前端 WorkerItem.capabilities 的字段全部可选，故不会出现未上报误判。
          capabilities: {
            maxInstances: this.jsonScalarToNumber(row.maxInstances, 0),
            skills: this.jsonArrayToStrings(row.skills),
            tools: this.jsonArrayToStrings(row.tools),
            // P6：引擎与能力位（前端/调度按此降级；缺省 = 旧 worker = opencode 全支持）
            engine: this.jsonStringToEngine(row.engine),
            engineCapabilities:
              this.jsonToObject(row.engineCapabilities) ?? undefined,
            models: this.jsonArrayToStrings(row.capModels),
          },
        }),
      );
    } catch (err) {
      // 引擎不支持 JSON_EXTRACT / 连接异常 → 降级为无 capabilities 列表（卡片计数显示 0），
      // 绝不因摘要字段失败而让整个节点列表 500。
      this.logger.warn(
        `[workers] findAll 摘要查询失败，降级为不含 capabilities 的列表：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      const rows = await this.prisma.worker.findMany({
        select: {
          id: true,
          workspaceId: true,
          name: true,
          opencodeVersion: true,
          load: true,
          status: true,
          lastHeartbeatAt: true,
          registeredAt: true,
          defaultModelId: true,
          codeVersion: true,
          updateState: true,
          rolledBack: true,
        },
        orderBy: { registeredAt: 'desc' },
      });
      return rows.map((w) => this.toWorkerView(w));
    }
  }

  /** JSON 标量（驱动可能给 number/string/BigInt）→ number；非法/缺省回退 fallback。 */
  private jsonScalarToNumber(value: unknown, fallback: number): number {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'number')
      return Number.isFinite(value) ? value : fallback;
    if (typeof value === 'bigint') return Number(value);
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /**
   * 布尔列 → boolean：MySQL tinyint(1) 驱动回 0/1、Prisma 回 boolean、降级路径回
   * 缺列（undefined），三种形态都归一化成二态。缺列/非法值一律 false
   * （= 没有回滚发生过的证据，而不是三态 null 让前端各写一遍判断）。
   */
  private jsonScalarToBoolean(value: unknown): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value !== 0n;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const n = Number(value);
      return Number.isFinite(n) && n !== 0;
    }
    return false;
  }

  /** JSON 数组列 → string[]：驱动可能回 string（未解析）或已解析数组，两种都归一化。 */
  /** 引擎类型归一（NULL/非字符串/未知值 → undefined = 顶层按 opencode 处理）。 */
  private jsonStringToEngine(value: unknown): 'opencode' | 'dsh' | undefined {
    if (value === null || value === undefined) return undefined;
    const raw = typeof value === 'string' ? value : String(value);
    const cleaned = raw.replace(/^"|"$/g, '').trim();
    if (cleaned === 'dsh') return 'dsh';
    if (cleaned === 'opencode') return 'opencode';
    return undefined;
  }

  private jsonArrayToStrings(value: unknown): string[] {
    if (Array.isArray(value)) {
      return value.filter((v): v is string => typeof v === 'string');
    }
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed)
          ? parsed.filter((v): v is string => typeof v === 'string')
          : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  /** JSON 列 → 对象（load 列；驱动可能回 string，统一解析为对象，失败回 null）。 */
  private jsonToObject(value: unknown): Prisma.JsonValue | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as Prisma.JsonValue;
      } catch {
        return null;
      }
    }
    return value as Prisma.JsonValue;
  }

  /** GET /workers/:id：单查，不存在 → 404 WORKER_NOT_FOUND。 */
  async findOne(id: string) {
    const worker = await this.prisma.worker.findUnique({ where: { id } });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    return this.toWorkerView(worker);
  }

  /**
   * C8：PATCH /workers/:id 配置/清除 worker 默认模型（管理员显式配置通道，
   * 区别于 C2 register 只显式上报才更新——本端点是确定性的覆写语义）。
   * - worker 不存在 → 404 WORKER_NOT_FOUND；
   * - defaultModelId 非空须存在于 models 目录且 enabled=true（findCatalogByRef 查
   *   providerID/modelID @@unique，defaultModelId 即该格式）→ 否则 400 MODEL_NOT_FOUND；
   * - null/缺省 → 清除/幂等跳过；返回更新后的 WorkerView（含 defaultModelId）。
   *
   * 扩展：dto.maxInstances 提供（非 undefined/null）时，把新并发上限合并进
   * Worker.capabilities（保留其余键），并经 T4a 心跳命令通道下发 set-max-instances
   * 给在线 worker；两者可同时提供，互不影响。
   */
  async updateDefaultModel(id: string, dto: UpdateWorkerModelDto) {
    const existing = await this.prisma.worker.findUnique({
      where: { id },
      select: { id: true, capabilities: true },
    });
    if (!existing) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    const { defaultModelId, maxInstances } = dto;
    if (
      defaultModelId !== null &&
      defaultModelId !== undefined &&
      defaultModelId !== ''
    ) {
      const catalog = await this.modelsService.findCatalogByRef(defaultModelId);
      if (!catalog || catalog.enabled === false) {
        throw new BadRequestException({
          code: MODEL_ERRORS.MODEL_NOT_FOUND,
          message: `默认模型 ${defaultModelId} 不存在于可用模型目录（或已停用）`,
        });
      }
    }
    const changesMaxInstances =
      maxInstances !== undefined && maxInstances !== null;
    const nextCapabilities = changesMaxInstances
      ? {
          ...((existing.capabilities &&
          typeof existing.capabilities === 'object' &&
          !Array.isArray(existing.capabilities)
            ? existing.capabilities
            : {}) as Record<string, unknown>),
          maxInstances,
        }
      : undefined;
    const row = await this.prisma.worker.update({
      where: { id },
      data: {
        ...(defaultModelId === undefined
          ? {}
          : { defaultModelId: defaultModelId || null }),
        ...(nextCapabilities !== undefined
          ? { capabilities: nextCapabilities as Prisma.InputJsonValue }
          : {}),
      },
    });
    if (changesMaxInstances) {
      this.enqueueCommand(id, {
        type: WORKER_COMMAND_TYPES.SET_MAX_INSTANCES,
        resourceVersion: 'set-max-instances',
        payload: { maxInstances },
      });
    }
    return this.toWorkerView(row);
  }

  /**
   * UX-01：POST /workers/:id/restart 远程重启（workers.edit 保护）。
   * worker 独立进程/容器，server 无进程控制能力——命令经 T4a 心跳下行通道下发，
   * worker 侧 RestartCoordinator 执行真实 serve 重启 + reRegister。worker 不存在
   * → 404 WORKER_NOT_FOUND。命令一次有效（心跳取出即清空）；offline worker 命令
   * 排队（恢复上线后由心跳取出执行）。返回命令入队确认，不含状态变更。
   */
  async requestRestart(id: string) {
    const worker = await this.prisma.worker.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    this.enqueueCommand(id, {
      type: WORKER_COMMAND_TYPES.RESTART,
      resourceVersion: 'remote-restart',
    });
    return {
      workerId: id,
      command: WORKER_COMMAND_TYPES.RESTART,
      queued: true,
    };
  }

  /**
   * worker-self-update：POST /workers/:id/update 下发自更新指令（workers.edit 保护）。
   *
   * - worker 不存在 → 404 WORKER_NOT_FOUND；
   * - offline → 409 WORKER_OFFLINE_UPDATE_UNREACHABLE：指令只在**心跳响应**里下发，
   *   离线的 worker 没有心跳可取，排队也永远不会被取出（UI 会显示「已下发」却什么都不
   *   发生）。与 requestRestart「离线也排队」的口径差异是有意的：重启/下线命令丢了代价
   *   小且可重下，更新指令丢了会让人误判更新状态，故直接拒绝让操作者先把它叫醒；
   * - server env `CODE_VERSION` 缺省 → 409 WORKER_UPDATE_NO_EXPECTED_VERSION：期望版本
   *   未知时没有「更新到哪个版本」的答案，下发一条没有目标的指令是撒谎；
   * - 幂等：已排队 update-worker → 直接返回同样的 `pending`（**不重复入队**，避免同一
   *   worker 队列里堆多条相同指令；此时返回的是那条已排队指令的版本，env 在两次点击
   *   之间若变了，返回的仍是真正会被执行的那个版本）。
   *
   * 返回体 `{status:'pending', version}`——与既有 restart/shutdown 端点不同：那两个返回
   * `queued` 布尔，而本端点的幂等语义要求两次调用**响应逐字相同**（UI 靠它显示
   * 「已下发，空闲后执行」），故不返回区分首次/重复的字段。
   *
   * `force`：强制更新策略。缺省 false = 空闲更新（有活跃会话时等待）；true = 跳过空闲判定。
   * 已排队空闲版时再请求强制 → 替换为强制版（不降级：已排队强制版时请求空闲版仍返回强制版）。
   */
  async requestUpdate(id: string, force = false) {
    const worker = await this.prisma.worker.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    if (worker.status === WORKER_STATUS.OFFLINE) {
      throw new ConflictException({
        code: WORKER_ERRORS.WORKER_OFFLINE_UPDATE_UNREACHABLE,
        message: 'Worker 当前离线，无法接收更新指令（请先恢复其上线）',
      });
    }
    const expectedVersion = resolveExpectedCodeVersion();
    if (expectedVersion === undefined) {
      throw new ConflictException({
        code: WORKER_ERRORS.WORKER_UPDATE_NO_EXPECTED_VERSION,
        message: '未配置期望版本（CODE_VERSION），无法下发更新指令',
      });
    }
    const pending = this.findPendingUpdateCommand(id);
    if (pending) {
      const pendingForce =
        (pending.payload as { force?: boolean } | undefined)?.force === true;
      // 已排队强制版，或本次只要空闲版：保持现有（强制不降级为空闲）。
      if (pendingForce || !force) {
        return {
          status: UPDATE_REQUEST_STATUS,
          version: pending.resourceVersion,
        };
      }
      // 本次要求强制、现有是空闲版：替换掉旧指令。
      const rest = (this.pendingCommands.get(id) ?? []).filter(
        (c) => c !== pending,
      );
      if (rest.length > 0) {
        this.pendingCommands.set(id, rest);
      } else {
        this.pendingCommands.delete(id);
      }
    }
    this.enqueueCommand(id, {
      type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
      resourceVersion: expectedVersion,
      ...(force ? { payload: { force: true } } : {}),
    });
    this.logger.log(
      `worker ${id} 已入队 update-worker 指令（${force ? '强制更新' : '空闲更新'}）→ 目标版本 ${expectedVersion}`,
    );
    return { status: UPDATE_REQUEST_STATUS, version: expectedVersion };
  }

  /**
   * UX-01：POST /workers/:id/shutdown 远程下线（workers.edit 保护）。
   * 双管齐下：① 立即标 offline——调度器（assignWorker status != offline 过滤）
   * 停止分配新任务、前端列表即时反映；② enqueueCommand SHUTDOWN——worker 心跳
   * 取出后优雅退出进程（停心跳 + flush 事件 + stop serve + exit），进程退出后
   * 心跳停止不会再刷回 online（30s 健康检查兜底维持 offline）。
   * worker 不存在 → 404 WORKER_NOT_FOUND；同步清理该 worker 的 mcpStatus 内存态。
   */
  async requestShutdown(id: string) {
    const worker = await this.prisma.worker.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    this.enqueueCommand(id, {
      type: WORKER_COMMAND_TYPES.SHUTDOWN,
      resourceVersion: 'remote-shutdown',
    });
    await this.prisma.worker.update({
      where: { id },
      data: { status: WORKER_STATUS.OFFLINE },
    });
    this.workerMcpStatus.delete(id);
    return {
      workerId: id,
      command: WORKER_COMMAND_TYPES.SHUTDOWN,
      queued: true,
      status: WORKER_STATUS.OFFLINE,
    };
  }

  /**
   * DELETE /workers/:id 删除离线 worker（workers.delete 保护）。
   * - 不存在 → 404 WORKER_NOT_FOUND；
   * - 非 offline（online/degraded）→ 409 WORKER_ONLINE_NOT_REMOVABLE（防运行中误删，
   *   先经 shutdown/下线后再删）；
   * - offline → 事务内清理全部 workerId 外键引用（schema onDelete: Restrict，不依赖
   *   DB 级联）后物理删除：worker_model_availabilities 硬删、worker 会话实例关联硬删
   *   （软删 removedAt 不解除 FK Restrict，必须删行）、sessions.workerId/instanceRef 置空、
   *   teams.preferredWorkerId 与 team_members.preferredWorkerId 置空（团队/成员两级软绑定的
   *   「首选 worker」；列无 FK/无索引，按应用层清理惯例兜底）；成功同步清理该 worker 的
   *   workerMcpStatus/pendingCommands 内存态。
   */
  async remove(id: string) {
    const worker = await this.prisma.worker.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: WORKER_ERRORS.WORKER_NOT_FOUND,
        message: `Worker ${id} 不存在`,
      });
    }
    if (worker.status !== WORKER_STATUS.OFFLINE) {
      throw new ConflictException({
        code: WORKER_ERRORS.WORKER_ONLINE_NOT_REMOVABLE,
        message: '仅离线 Worker 可删除，请先停止/下线',
      });
    }
    await this.prisma.$transaction([
      this.prisma.workerModelAvailability.deleteMany({
        where: { workerId: id },
      }),
      this.prisma.taskGroupInstance.deleteMany({ where: { workerId: id } }),
      this.prisma.session.updateMany({
        where: { workerId: id },
        data: { workerId: null, instanceRef: null },
      }),
      this.prisma.team.updateMany({
        where: { preferredWorkerId: id },
        data: { preferredWorkerId: null },
      }),
      this.prisma.teamMember.updateMany({
        where: { preferredWorkerId: id },
        data: { preferredWorkerId: null },
      }),
      this.prisma.worker.delete({ where: { id } }),
    ]);
    this.workerMcpStatus.delete(id);
    this.pendingCommands.delete(id);
    return { id, deleted: true };
  }

  // ---- LifecycleManager 骨架（T10 WorkerDispatcher 接入 WorkerClient 后实现，本任务不接 T8） ----

  /** T10：在 worker 上创建 opencode 会话实例。 */
  async createInstance(_workerId: string, _sessionId: string): Promise<never> {
    throw new NotImplementedException({
      code: WORKER_ERRORS.NOT_IMPLEMENTED,
      message:
        'createInstance 由 T10 WorkerDispatcher 接入 WorkerClient 后实现',
    });
  }

  /** T10：abort 正在执行的 worker 会话。 */
  async abortSession(_workerId: string, _instanceId: string): Promise<never> {
    throw new NotImplementedException({
      code: WORKER_ERRORS.NOT_IMPLEMENTED,
      message: 'abortSession 由 T10 WorkerDispatcher 接入 WorkerClient 后实现',
    });
  }

  /** T10：下发 prompt 到 worker 会话。 */
  async dispatchPrompt(
    _workerId: string,
    _instanceId: string,
    _prompt: string,
  ): Promise<never> {
    throw new NotImplementedException({
      code: WORKER_ERRORS.NOT_IMPLEMENTED,
      message:
        'dispatchPrompt 由 T10 WorkerDispatcher 接入 WorkerClient 后实现',
    });
  }

  /** 剩余容量 = capabilities.maxInstances - load.instances（load 缺省按 0）。 */
  private remainingCapacity(worker: {
    capabilities: Prisma.JsonValue;
    load: Prisma.JsonValue | null;
  }): number {
    const caps = (worker.capabilities ??
      {}) as Partial<WorkerCapabilitiesShape>;
    const load = (worker.load ?? {}) as Partial<WorkerLoadShape>;
    return (caps.maxInstances ?? 0) - (load.instances ?? 0);
  }

  /**
   * Worker 行 → 对外视图（剔除 tokenHash；T9：合并该 worker 最近上报的 mcpStatus）。
   *
   * capabilities 会**剔除 `models`** 再返回：那是 serve 探测到的全量模型目录
   * （实测 7701 项，约 250KB），只用于注册时入库同步（syncFromWorkerCapabilities），
   * 对前端展示毫无用处——详情接口原样透传会让单次响应达 253KB。
   * 展示"可用模型"请用 `executableModels`（真正可执行的那几个，见 worker 详情页）。
   *
   * findAll 列表接口本就用 SQL 摘要重建轻量 capabilities（不含 models），此处统一口径。
   */
  private toWorkerView(worker: {
    id: string;
    workspaceId?: string;
    name: string | null;
    opencodeVersion: string;
    capabilities?: Prisma.JsonValue;
    load: Prisma.JsonValue | null;
    status: string;
    lastHeartbeatAt: Date | null;
    registeredAt: Date;
    defaultModelId: string | null;
    codeVersion?: string | null;
    updateState?: string | null;
    rolledBack?: unknown;
  }) {
    // 期望版本来自 server env（部署期常量，不落库）——每请求实时读，与心跳响应同源。
    const expectedVersion = resolveExpectedCodeVersion() ?? null;
    const codeVersion = worker.codeVersion ?? null;

    // ── 能否自更新 + 安装方式（供升级指引）────────────────────────────
    //
    // `selfUpdate` 由 worker 上报（`engineCapabilities.selfUpdate`）：
    // - `true`  → 控制面显示「更新」按钮，一键下发；
    // - `false` → 显示「升级命令」让用户复制（Windows 缺省关闭 / 无 systemd）；
    // - `undefined`（旧 worker 未上报）→ 回退到能力位引入之前的历史策略：非 Windows
    //   节点仍可一键自更新（老 worker 的 update-worker 心跳桥一直存在）。
    //   不能因为新增了 Windows 升级命令就把 Linux 老节点的自动升级退化成手动命令。
    const caps = worker.capabilities as {
      engineCapabilities?: { selfUpdate?: boolean };
    } | null;
    const reportedSelfUpdate = caps?.engineCapabilities?.selfUpdate;
    const installKind = resolveInstallKind({ name: worker.name });
    const canSelfUpdate = resolveCanSelfUpdate({
      reported: reportedSelfUpdate,
      installKind,
    });
    return {
      id: worker.id,
      workspaceId: worker.workspaceId,
      name: worker.name,
      opencodeVersion: worker.opencodeVersion,
      capabilities: this.stripHeavyCapabilities(worker.capabilities),
      load: worker.load,
      status: worker.status,
      lastHeartbeatAt: worker.lastHeartbeatAt,
      registeredAt: worker.registeredAt,
      defaultModelId: worker.defaultModelId,
      codeVersion,
      expectedVersion,
      updateState: normalizeReportedUpdateState(worker.updateState) ?? null,
      rolledBack: this.jsonScalarToBoolean(worker.rolledBack),
      updateAvailable: computeUpdateAvailable(codeVersion, expectedVersion),
      // ── 升级指引（本轮新增）─────────────────────────────────────────
      //
      // 为什么不能只靠 updateAvailable：它依赖 server env `CODE_VERSION`，而本地/内网
      // 部署常不配它 ⇒ 恒为 false ⇒ **UI 一个提示都没有**（用户以为已是最新）。
      // 这里给出与 CODE_VERSION 无关的降级路径：能否自更新 + 该怎么手动升级。
      canSelfUpdate,
      upgradeHint:
        canSelfUpdate === true
          ? undefined
          : buildUpgradeHint({
              canSelfUpdate,
              installKind,
              serverUrl: resolvePublicBaseUrl(),
              reason: selfUpdateDisabledReason({
                installKind,
                reported: reportedSelfUpdate,
              }),
            }),
      mcpStatus: this.workerMcpStatus.get(worker.id) ?? [],
    };
  }

  /**
   * 去掉 capabilities 中的重量级字段（仅 `models`）。
   *
   * 保留其余字段（maxInstances/skills/tools/port/baseUrl/execPort/executableModels）——
   * 那些都是小数组且前端在用。非对象/缺失 → 原样返回，不抛错。
   */
  private stripHeavyCapabilities(
    caps: Prisma.JsonValue | undefined | null,
  ): Prisma.JsonValue | null {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
      return caps ?? null;
    }
    const { models: _dropped, ...rest } = caps as Record<string, unknown>;
    return rest as Prisma.JsonValue;
  }
}
