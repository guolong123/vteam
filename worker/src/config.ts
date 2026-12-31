/**
 * worker 环境配置（T2 运行时骨架）。
 *
 * 全部从 process.env 读取并带默认值；X_WORKER_TOKEN 必填（缺失即抛错）。
 * 后续 T3-T6 统一通过 loadConfig() 返回的 WorkerConfig 访问，避免散落读 env。
 * 与 server 约定：SERVER_URL 默认 http://localhost:3000（nest 默认端口）。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { resolveWorkerEngine, type WorkerEngineKind } from './engine';

export interface WorkerConfig {
  /** 注册鉴权 token（对齐协议 X-Worker-Token header，D1）；必填 */
  workerToken: string;
  /** server 基址；默认 http://localhost:3000（nest 默认端口） */
  serverUrl: string;
  /** worker 唯一 id；默认 w_<hostname>（对齐协议 RegisterWorkerPayload.workerId 前缀） */
  workerId: string;
  /** worker 可读名称（注册时可选展示）；默认取 hostname */
  workerName: string;
  /**
   * worker 所属工作空间 id（env WORKSPACE_ID）。空 = 不指定，由服务端按既有归属/
   * 默认空间处理；多空间部署时每个空间的 worker 必须显式设置，否则会落到默认空间。
   */
  workspaceId?: string;
  /**
   * 空间 worker 加入码（env WORKER_JOIN_TOKEN）：非默认空间注册时服务端校验；
   * 由管理员 POST /workspaces/:id/worker-token 签发。
   */
  joinToken?: string;
  /** opencode serve 端口；0 = 随机端口（D2 端口冲突重试策略的随机起点，T3 由 OS 分配空闲端口） */
  opencodeServePort: number;
  /**
   * opencode serve 认证密码（OPENCODE_SERVER_PASSWORD，Basic Auth username=opencode，D2）。
   * ⚠️ v2 **恒开鉴权**：为空时 opencode 会自动生成随机密码并打到 stdout，worker 不解析它
   * 就会全线 401 → 默认 **fail-fast**（见 allowGeneratedPassword 的逃生开关）。
   */
  serverPassword: string;
  /**
   * 逃生开关（env OPENCODE_ALLOW_GENERATED_PASSWORD）：允许在**未配置**密码时，从 serve stdout
   * 的 `server password <pw>` 行捕获 opencode 自动生成的密码并采用。
   * 默认 false（v2 恒开鉴权 → 密码为空即 fail-fast，给出可操作错误）。
   */
  allowGeneratedPassword: boolean;
  /**
   * 驱动模式开关（env OPENCODE_V2_ENABLED）：**恒为 true**（T18 起单轨）。
   *
   * ⚠️ 显式 false（`OPENCODE_V2_ENABLED=false`）在 `loadConfig` 阶段**直接抛错**：
   * v1 驱动已随 v2 切换删除（计划 §9.3 的回滚保险用尽），留一个「看起来能切、实际切不了」
   * 的开关 = 故障时按错方向排查。唯一有效回退是回滚镜像/代码到 v1.0.x（并回滚数据卷）。
   */
  opencodeV2Enabled: boolean;
  /**
   * 执行引擎类型（env `WORKER_ENGINE`，P1 / 计划 D1）：`opencode`（默认）| `dsh`。
   *
   * 语义：**只是后端运行时不同**——server 配置、web 界面、用户使用方式一律不变。
   * 未知值在 `loadConfig` 阶段**响亮失败**（`resolveWorkerEngine` 抛错），不静默回落
   * opencode（否则运维会以为切成功了、实际跑的还是老引擎）。
   */
  engine: WorkerEngineKind;
  /** dsh：`dsh` 可执行文件路径（缺省 PATH 上的 `dsh`）。 */
  dshBin?: string;
  /** dsh：DSH home 目录（隔离；缺省 `<workDir>/.dsh-home`）。 */
  dshHome?: string;
  /** dsh：模型 provider 路由（缺省 `deepseek-official`）。 */
  dshProvider?: string;
  /** dsh：模型 id（缺省 `deepseek-v4-flash`）。 */
  dshModel?: string;
  /** dsh：模型 API key（env `DSH_API_KEY`；凭据走 spawn env，不落盘）。 */
  dshApiKey?: string;
  /** dsh：自定义端点（自建 OpenAI 兼容网关时必填）。 */
  dshBaseUrl?: string;
  /**
   * dsh：provider 请求头名（如 opencode-go 网关要求 `x-opencode-session`）。
   * 缺省不注入任何头（直连标准 OpenAI 兼容端点）。
   */
  dshSessionHeader?: string;
  /** dsh：上述请求头的值（缺省用 workerId，保证同一 worker 稳定）。 */
  dshSessionHeaderValue?: string;
  /**
   * dsh：系统提示词（env `DSH_SYSTEM_PROMPT`）。
   *
   * 写入 patch 的 `system-prompt.personaPrefix`（DSH 正规通道，走模型 system 段），
   * 不再拼进用户消息。缺省为空 = 用 DSH 自己的身份开场白。
   */
  dshSystemPrompt?: string;
  /** 心跳间隔 ms；默认 10000（D1：10s 心跳，server 30s=3 周期判 offline） */
  heartbeatIntervalMs: number;
  /** 资源指标采集开关（env WORKER_METRICS_ENABLED，默认 true；关闭后心跳不带 metrics、/metrics 不采集资源） */
  metricsEnabled: boolean;
  /** GET /metrics 抓取 token（env WORKER_METRICS_TOKEN；空 = 不暴露抓取端点，fail-closed） */
  metricsToken?: string;
  /** 日志级别；默认 info */
  logLevel: string;
  /**
   * opencode serve 工作目录（T5：.opencode/tools/ 注入落点）。
   * 缺省按平台：POSIX `/data/vteam-worker`，win32 `%LOCALAPPDATA%\vteam-worker`（见 defaultWorkDir）。
   */
  workDir: string;
  /** SSH 私钥路径（T5 git 凭证注入：GIT_SSH_KEY_PATH，D6 2B）；可选，空 = 不注入 GIT_SSH_COMMAND */
  gitSshKeyPath: string;
  /** worker 对控制面公布的基址主机（D2：capabilities.baseUrl 上报用；容器 compose 设 http://worker） */
  workerAdvertiseHost: string;
  /** WORKER_ADVERTISE_HOST 是否显式设置（env 中非空值即 true）。未显式设置时上报 baseUrl 为
   *  http://127.0.0.1（仅本机可访问）——外部/跨机 worker 场景需启动告警引导（见 index.ts）。 */
  workerAdvertiseHostExplicit: boolean;
  /**
   * 是否运行在容器里（docker / podman / k8s）。
   *
   * 为什么需要：`detectLocalIPv4` 按**网卡名**跳过 docker/veth 等虚拟网卡，但**容器内的网卡
   * 就叫 `eth0`**（veth 的容器端）⇒ 探测到的是**容器 IP**（如 172.18.0.2），
   * 控制面（另一台机器）根本不可达 ⇒ 注册成功、派发时 `fetch failed`（用户实测踩到）。
   * 容器场景下必须显式给 WORKER_ADVERTISE_HOST=<宿主机 IP>，故启动期要能识别并强告警。
   */
  inContainer: boolean;
  /**
   * opencode serve 绑定地址（D2：默认 127.0.0.1 保住本地铁律）。
   *
   * ⚠️ v2：控制面**不**直连 opencode serve（只连 worker 执行端点）⇒ 跨机/集群外 worker
   * 也**不必**为控制面把它改成 0.0.0.0——serve 只在 worker 进程内部使用，留在回环更安全。
   */
  opencodeServeHostname: string;
  /**
   * 透传给 `opencode serve` 的**额外 CLI 参数**（env `OPENCODE_SERVE_EXTRA_ARGS`，JSON string[]）。
   *
   * 例：`OPENCODE_SERVE_EXTRA_ARGS='["--cors","http://example.com","--log-level","debug"]'`。
   *
   * 语义：**追加在 worker 固定参数之后**（`serve --port <p> --hostname <h> --print-logs`），
   * 透传 opencode 自身的 flag；但**保留参数不可覆盖**——`serve` / `--port` / `--hostname` /
   * `--print-logs` / `--pure` / `--stdio` / `--service` / `--standalone` / `--server` /
   * `--help` / `--version` / `--wizard`（含 `--port=x` 形式）由 `OpencodeServer` 拒绝
   * （否则与 worker 端口探测、健康检查、隔离配置域、鉴权约定冲突）。**不传 = 空数组**。
   * env 解析只做形状校验（`parseServeExtraArgs`）；保留参数在 `OpencodeServer` 启动时再拒。
   */
  opencodeServeExtraArgs: string[];
  /**
   * 启动时 opencode 低于最低支持版本（2.4.5）→ 自动 `npm i -g` 升级（默认开启）。
   * worker 自更新只覆盖自身发布包，不会升级独立的 opencode npm 包；关闭用
   * WORKER_AUTO_UPGRADE_OPENCODE=0。
   */
  autoUpgradeOpencode: boolean;
  /** C2：worker 默认模型（env WORKER_DEFAULT_MODEL，id 格式 providerID/modelID）；未设 = 不指定（serve 默认） */
  defaultModelId?: string;
  /**
   * 内置 vteam MCP 地址覆盖（env WORKER_MCP_URL，可选）。
   * 默认取 server 下发的 mcp_servers.url（seed 的 PLATFORM_MCP_URL）——K8s 内为
   * 集群服务名（http://vteam-server:3000/api/v1/platform-mcp），集群外 worker 无法
   * 解析。注册时上报本值（capabilities.mcpUrl），server 在 worker 拉取 mcp-servers
   * 时按 worker 覆盖内置地址下发。未设置 = 用全局地址。
   */
  mcpUrl?: string;
  /**
   * T10：执行端点端口（env WORKER_EXEC_PORT，node:http POST /execute，与 serve 端口解耦）。
   * 随注册 capabilities.execPort 上报，server 据此发现执行端点；默认 4198。
   */
  workerExecPort: number;
  /**
   * T10：执行端点首字阈值 ms（env WORKER_FIRST_TOKEN_TIMEOUT_MS）。audit 模式下只用于
   * 记录“首字慢/长时间无输出”审计日志（不再 abort）；abort 模式保留旧中止行为。
   * 缺省 0=禁用该阈值。首字出现后无完成超时。
   */
  workerFirstTokenTimeoutMs: number;
  /**
   * 模型错误处理策略（env WORKER_ERROR_POLICY，默认 audit）：audit=只记审计日志、
   * 不主动中止（由 opencode 自身重试/终态收敛）；abort=旧的超时/关键词提前中止行为。
   */
  workerErrorPolicy: 'audit' | 'abort';
  /**
   * worker 最大并发会话数（env WORKER_MAX_INSTANCES，随注册 capabilities.maxInstances
   * 上报，server 容量调度 capacity = maxInstances - load.instances 据此分派）。
   * 默认 5——serve 实测支持多 session 并行；长任务（模型思考/限流重试）执行中
   * 仍可调度新消息。配置为 ≤0 等非法值兜底默认值。
   */
  workerMaxInstances: number;
  /**
   * worker 执行总时长上限 ms（env WORKER_TOTAL_TIMEOUT_MS，opt-in）。自 awaitCompletion
   * 开始计时，首字出现后到期限仍无完成（step-finish）→ abort + 抛「执行总时长超限」。
   * 默认 0 = 禁用（保持既有「首字后无完成超时」契约，判死由 server 空闲 watchdog 负责）。
   */
  workerTotalTimeoutMs: number;
  /**
   * 独立模式（env WORKER_STANDALONE）：true = 跳过控制面注册/心跳/资源拉取，
   * serve + 执行端点照常启动（无 SERVER_URL 可达也能起）。默认 false = 现行注册模式。
   */
  standalone: boolean;
  /**
   * 会话迁移总开关（env SESSION_MIGRATION_ENABLED，默认 false）。
   * 控制面据此决定是否启用会话导出/导入/迁移；worker 端点始终挂载（X-Worker-Token 守卫）。
   */
  sessionMigrationEnabled: boolean;
  /**
   * 单次会话导出最大字节数（env SESSION_EXPORT_MAX_BYTES，默认 50MB = 52428800）。
   * 超过上限时驱动拒绝整段解析并抛 SESSION_EXPORT_TOO_LARGE，执行端点返回 413。
   */
  sessionExportMaxBytes: number;
  /**
   * 会话导出/导入/删除请求超时 ms（env SESSION_TRANSFER_TIMEOUT_MS，默认 120000）。
   * 大会话序列化/传输慢，单独使用比普通请求更长的超时。
   */
  sessionTransferTimeoutMs: number;
  /**
   * opencode 隔离配置域（T16b）：serve 子进程的 HOME / XDG_* 全部指向它，
   * 宿主机的全局配置、全局插件、全局 AGENTS.md 不在作用域内。
   */
  isolationScope: OpencodeIsolationScope;
}

/* -------------------------------------------------------------------------- *
 * 隔离配置域（T16b：T6 结论「v2 没有 --pure 等价物」的落地）
 * -------------------------------------------------------------------------- */

/**
 * 隔离根目录的 env 名（运维可覆盖；缺省 = `<HOME>/.opencode-iso`）。
 *
 * 为什么需要它：opencode **v2 删掉了 `--pure`**（T6 实测 13 例矩阵），
 * `plugins: []` / `instructions: []` / `experimental` / `OPENCODE_CONFIG*` **全部无效**
 * （`plugins` 是跨配置**合并**语义、`instructions` 只能**追加**），
 * `OPENCODE_DISABLE_PROJECT_CONFIG=1` 会连**项目 `opencode.json`** 一起杀掉（vteam 不能用），
 * `plugins: ["-*"]` 会把内置 agent/provider 一起关掉（`Agent not found: "build"`）——
 * ⇒ **唯一可靠手段 = 隔离配置发现路径**：给 serve 一个自己的 `HOME` / `XDG_CONFIG_HOME`，
 * 宿主机的全局配置、全局插件、全局 `AGENTS.md` 全部不在作用域内。
 */
export const OPENCODE_ISOLATION_ROOT_ENV = 'OPENCODE_ISOLATION_ROOT';

/** 隔离根目录的默认目录名（挂在 worker 自己的 HOME 下）。 */
const ISOLATION_ROOT_DIR_NAME = '.opencode-iso';

/**
 * opencode 隔离配置域的目录布局（T16b）。
 *
 * 布局（全部在**同一个持久化卷**上）：
 * ```
 * <root>/                        隔离根（= <HOME>/.opencode-iso，落在 worker_home 卷上）
 *   home/                        子进程 HOME（**空目录** → 任何 $HOME 兜底路径都落在隔离域内）
 *   config/opencode/opencode.json  全局配置（provider 段）      ← XDG_CONFIG_HOME=<root>/config
 *   data/opencode/auth.json        模型凭据                      ← XDG_DATA_HOME=<root>/data
 *   data/opencode/opencode.db      v2 会话库（SQLite）            ← 同上
 *   data/opencode/log/opencode.log serve 诊断日志                ← 同上
 *   state/opencode/                状态                          ← XDG_STATE_HOME=<root>/state
 *   cache/opencode/                缓存                          ← XDG_CACHE_HOME=<root>/cache
 * ```
 *
 * ⚠️ **为什么落在 worker 的 HOME 下（而不是 workDir 下）**：
 * ① workDir 是 **opencode 的项目作用域**（serve cwd = workDir，vteam 的项目 `opencode.json`
 *    与 `.opencode/` 注入物都在那儿）——把"全局作用域"塞进项目作用域会让两层的边界变模糊；
 * ② worker 的 HOME **本来就是**部署里为 opencode 数据持久化预留的卷
 *    （compose：`worker_home:/root`，注释明写"opencode.db 会话库、auth.json 模型凭据、log"；
 *    chart：`HOME=/root` + `worker-home` PVC）——⇒ 隔离根默认落在这块已有持久化卷上，
 *    **部署侧零改动**，且与 v1 的旧数据（`<HOME>/.local/share/opencode/`）天然隔离
 *    （不复用 v1 数据卷，符合计划 T16b 的"回滚关系"）。
 */
export interface OpencodeIsolationScope {
  /** 隔离根目录（启动日志打印的就是它；不含任何密文） */
  root: string;
  /** 子进程 HOME（空目录 → 宿主的 ~/.config、~/.local/share 一律不在作用域内） */
  home: string;
  /** 子进程 XDG_CONFIG_HOME（全局配置 / 全局插件 / 全局 AGENTS.md 的作用域） */
  configHome: string;
  /** 子进程 XDG_DATA_HOME（auth.json / 会话库 / 日志） */
  dataHome: string;
  /** 子进程 XDG_STATE_HOME */
  stateHome: string;
  /** 子进程 XDG_CACHE_HOME */
  cacheHome: string;
  /** 全局 opencode 配置文件（provider 段的落点） */
  configFile: string;
  /** 模型凭据文件（auth.json 的落点） */
  authJsonFile: string;
  /** serve 诊断日志文件（次级错误源） */
  logFile: string;
  /** v2 会话库（SQLite；**绝不可删**——D11 铁律） */
  dbFile: string;
}

/**
 * 解析隔离配置域。
 *
 * - 根目录：`env.OPENCODE_ISOLATION_ROOT`（非空则用它）→ 缺省 `<HOME>/.opencode-iso`；
 * - `HOME` 取 `os.homedir()`（POSIX 下它本身就优先读 `$HOME`；用 os 而非 env 是为了让
 *   单测能 mock 住 home——`exec/local-config.ts` 也走同一套默认落点）。
 *
 * 纯函数（不碰文件系统），单测可直接断言布局。
 */
export function resolveIsolationScope(
  env: NodeJS.ProcessEnv = process.env,
): OpencodeIsolationScope {
  const rawRoot = (env[OPENCODE_ISOLATION_ROOT_ENV] ?? '').trim();
  const root =
    rawRoot !== '' ? path.resolve(rawRoot) : path.join(os.homedir(), ISOLATION_ROOT_DIR_NAME);
  const home = path.join(root, 'home');
  const configHome = path.join(root, 'config');
  const dataHome = path.join(root, 'data');
  const stateHome = path.join(root, 'state');
  const cacheHome = path.join(root, 'cache');
  return {
    root,
    home,
    configHome,
    dataHome,
    stateHome,
    cacheHome,
    configFile: path.join(configHome, 'opencode', 'opencode.json'),
    authJsonFile: path.join(dataHome, 'opencode', 'auth.json'),
    logFile: path.join(dataHome, 'opencode', 'log', 'opencode.log'),
    dbFile: path.join(dataHome, 'opencode', 'opencode.db'),
  };
}

/**
 * 物化隔离配置域的目录（mkdir -p 五个落点）。
 *
 * 为什么由 worker 显式建：serve 的 `HOME` / `XDG_*` 全部指向这里，空目录会让部分
 * 依赖 HOME 存在的路径解析失败；提前建好也让"隔离域落在哪个卷"在启动日志里一眼可见。
 * 失败**不阻断启动**（opencode 自己也会按需创建），只告警。
 *
 * @returns 实际创建的目录列表（失败时返回已成功的部分）。
 */
export function ensureIsolationScope(scope: OpencodeIsolationScope): string[] {
  const created: string[] = [];
  for (const dir of [
    scope.root,
    scope.home,
    scope.configHome,
    scope.dataHome,
    scope.stateHome,
    scope.cacheHome,
  ]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      created.push(dir);
    } catch (err) {
      console.warn(
        `[config] 隔离配置域目录创建失败（忽略，serve 会自行按需创建）: ${dir} (${(err as Error).message})`,
      );
    }
  }
  return created;
}

/**
 * 虚拟网卡名前缀表（统一小写比较，见 detectLocalIPv4）。
 *
 * 为什么需要 Windows 条目：这张表最初是 **Linux 视角**（docker/veth/br-/vnic/virbr/cni/flannel），
 * 而 Windows 上装了 Docker Desktop / WSL2 / Hyper-V 后会出现 `vEthernet (Default Switch)`、
 * `vEthernet (WSL (Hyper-V firewall))`、`VMware Network Adapter VMnet8`、
 * `VirtualBox Host-Only Network`、`Tailscale`、`Loopback Pseudo-Interface 1` 等虚拟适配器。
 * 其中 `vEthernet` 恰好是大小写敏感的陷阱：旧实现 `name.startsWith('veth')` 对它为 **false**
 * （第 2 个字符是 `E`）⇒ 会把 172.x 的 Hyper-V 地址上报给控制面，执行端点不可达
 * （与 config.ts 中 inContainer 注释里记录的「容器 eth0 被选中」是同一类故障）。
 */
const VIRTUAL_INTERFACE_PREFIXES = [
  // Linux：容器/桥接/隧道
  'docker',
  'veth',
  'br-',
  'vnic',
  'virbr',
  'cni',
  'flannel',
  // Windows：Hyper-V / WSL2 / VMware / VirtualBox / 回环 / 抓包 / VPN（全部小写比较）
  'vethernet',
  'wsl',
  'vmware',
  'vmnet',
  'virtualbox',
  'hyper-v',
  'loopback',
  'npcap',
  'tailscale',
  'vpn',
  'tap',
];

/**
 * 名字像「物理/主用网卡」的前缀（小写）：Windows 的 `Ethernet` / `Ethernet 2` / `Wi-Fi`、
 * macOS 的 `en0`/`en1`、Linux 的 `eth0`/`eth1`。
 *
 * 为什么需要优先级而不是「按 networkInterfaces 返回顺序取第一个」：Windows 上
 * `os.networkInterfaces()` 的键顺序**不保证**真实网卡在前（装 WSL2/Hyper-V 后顺序随虚拟
 * 适配器创建顺序变化，[需 Windows 真机复验]），而前缀表不可能穷举所有虚拟网卡名
 * （用户可自定义适配器名）。先把「明显是物理网卡」的挑出来，能显著降低选中 172.x
 * 虚拟地址的概率；剩下的一律按原顺序兜底。
 */
const PREFERRED_INTERFACE_PREFIXES = ['ethernet', 'wi-fi', 'wifi', 'wlan', 'en0', 'en1', 'eth'];

/**
 * 自动探测本机非回环网卡 IPv4，作为 WORKER_ADVERTISE_HOST 缺省来源（用户未显式设置时
 * 用探测到的内网 IP 上报，替代固定回退 http://127.0.0.1——后者仅本机可访问，跨机 worker
 * 控制面连不上）。
 *
 * 规则（按顺序）：
 * 1. 跳过虚拟网卡（`VIRTUAL_INTERFACE_PREFIXES`，**网卡名统一小写比较**——Windows 的
 *    `vEthernet`/`VMware` 大小写不一致，大小写敏感的前缀匹配会漏掉它们）；
 * 2. 跳过 `internal`（回环）与 **169.254.0.0/16 链路本地地址**（Windows 在 DHCP 失败/
 *    网卡未连接时会给出 169.254.x.x，报文不可路由；上报它 = 控制面必然 fetch failed）；
 * 3. 优先返回名字像物理网卡的候选（`PREFERRED_INTERFACE_PREFIXES`），没有才按返回顺序
 *    取第一个其它非虚拟候选。
 *
 * 返回裸 IP 字符串（如 "192.168.1.10"）；无命中（全回环/无网卡/仅 IPv6/全链路本地）
 * 返回 undefined。
 *
 * 纯函数：网卡表可注入（缺省 `os.networkInterfaces()`），单测不需要 mock 内置模块；
 * `interfaces` 参数也是 Windows 真机复验时的注入点（把真机抓到的适配器表喂进来断言选中的网卡）。
 */
export function detectLocalIPv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | undefined {
  const candidates: Array<{ name: string; address: string }> = [];
  for (const name of Object.keys(interfaces)) {
    const lowerName = name.toLowerCase();
    if (VIRTUAL_INTERFACE_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) {
      continue;
    }
    for (const net of interfaces[name] ?? []) {
      // Node 18.0–18.3 的 family 是数字 4（P2-10）：同时接受字符串 'IPv4' 与数字 4，
      // 否则老 Windows 机器上探测恒失败（静默回落到 127.0.0.1）。
      const family: unknown = net.family;
      if (net.internal || (family !== 'IPv4' && family !== 4)) {
        continue;
      }
      // 链路本地地址（169.254.0.0/16）不可路由，不作为上报基址。
      if (net.address.startsWith('169.254.')) {
        continue;
      }
      candidates.push({ name: lowerName, address: net.address });
    }
  }
  const preferred = candidates.find((candidate) =>
    PREFERRED_INTERFACE_PREFIXES.some((prefix) => candidate.name.startsWith(prefix)),
  );
  return (preferred ?? candidates[0])?.address;
}

/**
 * WORK_DIR 的平台缺省值（纯函数，便于单测；loadConfig 用它替换硬编码 `'/data/vteam-worker'`）。
 *
 * - POSIX（linux/darwin…）：保持 `'/data/vteam-worker'`，**不改动现网 Linux 行为**；
 * - win32：`%LOCALAPPDATA%\vteam-worker`（缺 LOCALAPPDATA 时回落 `os.homedir()`）。
 *
 * 为什么 win32 不能沿用 POSIX 绝对路径：`path.resolve('/data/vteam-worker')` 在 Windows 上
 * 变成 `C:\data\vteam-worker`，**非管理员账号无法在盘符根下建目录**（EPERM/EACCES）⇒
 * installGitTools 的 mkdir 失败 → serve 以不存在的 cwd 启动 → 报「spawn 失败」，
 * 根因与「没装 opencode」撞车，极难排查。[需 Windows 真机复验] LOCALAPPDATA 在
 * 服务账号/漫游配置下的实际值，以及该目录的 ACL 是否满足凭证文件落盘要求。
 *
 * 注意：LOCALAPPDATA 只用于**本地**数据（不漫游），worker 的 workDir 是纯本地工作区，
 * 语义正确；env 显式设置 WORK_DIR 时优先用 env（见 loadConfig）。
 */
export function defaultWorkDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== 'win32') {
    return '/data/vteam-worker';
  }
  const localAppData = (env.LOCALAPPDATA ?? '').trim();
  return path.join(localAppData !== '' ? localAppData : os.homedir(), 'vteam-worker');
}

/**
 * 引擎/平台组合支持矩阵校验：Windows 原生 worker 首版**只支持 opencode**。
 *
 * 为什么在 config 层直接拒（而不是启动后降级）：dsh 在 win32 上有上游代码
 * （`dsh-sandbox-local` 的 win32 后端链 = windows-acl 受限令牌，档位上游自标 `partial`），
 * 但 vteam 的接线是 Linux 形状的：安装器走 bash + apt 装 bubblewrap、`dsh` 的 bin 是 JS
 * （Windows 上只有 `dsh.cmd` shim，无法被直接 spawn）、且 `dsh-session-persistence-jsonl`
 * 依赖的 `node-addon-system` 的 flock 在非 linux/darwin 上直接抛
 * `ERR_FLOCK_UNSUPPORTED_PLATFORM`。全部未在真机验证过 ⇒ **静默放行 = 首版失败原因不可判定**，
 * 故宁可启动即响亮失败并给出可操作指引。
 *
 * @param engine   resolveWorkerEngine 解析出的引擎
 * @param platform 平台（缺省当前进程平台；参数化便于单测）
 * @throws win32 + dsh 组合抛出可操作错误；其它组合一律放行。
 *
 * [需 Windows 真机复验] 解禁 dsh 的条件：真机 smoke 全绿 + `dsh --profile sdk` 一次真实
 * 会话成功（含会话持久化不报 ERR_FLOCK_UNSUPPORTED_PLATFORM）后再放开本闸门。
 */
export function assertEngineSupported(
  engine: WorkerEngineKind,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32' || engine !== 'dsh') {
    return;
  }
  throw new Error(
    '[config] Windows 原生 worker 首版只支持 opencode 引擎（WORKER_ENGINE=opencode）：' +
      'dsh 的 Linux 沙箱链（bwrap/landlock）在 Windows 上不存在，' +
      '其依赖的 flock 会话持久化在 win32 不受支持，且 dsh 的 npm 全局入口是 .cmd shim' +
      '（无法被直接 spawn）。' +
      '修复方向：① 设置 WORKER_ENGINE=opencode（或删除该变量走缺省）；' +
      '② 若确需在 Windows 用 dsh，请先用真机验证 dsh 的 win32 沙箱链 + 绝对路径入口，' +
      '并解禁本校验（后续版本）。',
  );
}

/**
 * 是否运行在容器里：`/.dockerenv` 存在，或 `/proc/1/cgroup` 命中 docker/kubepods/containerd/libpod。
 * 纯函数（只读文件），独立导出便于单测 mock。
 */
export function detectContainerized(): boolean {
  try {
    if (fs.existsSync('/.dockerenv')) {
      return true;
    }
  } catch {
    // 读不到就当非容器
  }
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    return /(docker|kubepods|containerd|libpod)/.test(cgroup);
  } catch {
    return false;
  }
}

/** 解析非负整数配置项；缺省/空串回落默认值，非法值抛错。 */
function parseNonNegativeInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new Error(`[config] ${name} 必须是非负整数，收到: "${raw}"`);
  }
  return value;
}

/**
 * 解析正整数配置项（必须 ≥ 1）；缺省/空串回落默认值。
 * 非法值（NaN/非整数/≤0）不抛错，兜底默认值并打 warn——并发上限误配成 ≤0/NaN 会
 * 回归单实例行为，兜底比抛错更利于运维自愈；区别于 parseNonNegativeInt 的抛错语义。
 */
function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1 || !Number.isInteger(value)) {
    console.warn(`[config] ${name} 非法值 "${raw}"（须为 ≥1 的整数），回落默认 ${fallback}`);
    return fallback;
  }
  return value;
}

/**
 * 解析 `OPENCODE_SERVE_EXTRA_ARGS`：JSON string[]（透传给 `opencode serve` 的额外 CLI 参数）。
 *
 * - 缺省/空串/纯空白 → `[]`；
 * - **响亮失败**（不静默丢弃）：非法 JSON / 非数组 / 元素非字符串 / 空字符串元素 → 抛错；
 * - 保留参数不可覆盖由 `OpencodeServer` 在启动时拒绝（见 opencode-server.ts），本函数只做形状校验。
 */
export function parseServeExtraArgs(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `[config] OPENCODE_SERVE_EXTRA_ARGS 必须是 JSON string[]，解析失败: ${(err as Error).message}`,
    );
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(
      `[config] OPENCODE_SERVE_EXTRA_ARGS 必须是 JSON string[]，收到: ${raw}`,
    );
  }
  if ((parsed as string[]).some((item) => item === '')) {
    throw new Error('[config] OPENCODE_SERVE_EXTRA_ARGS 不允许空字符串元素');
  }
  return [...(parsed as string[])];
}

function parseBool(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(value)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(value)) {
    return false;
  }
  console.warn(`[config] ${name} 非法值 "${raw}"（须为 true/false/1/0/yes/no/on/off），回落默认 ${fallback}`);
  return fallback;
}

/**
 * 驱动模式开关解析（T18 起单轨）。
 *
 * 显式 false → **抛错**（响亮失败，绝不静默）：v1 驱动已随 v2 切换删除，
 * `OPENCODE_V2_ENABLED=false` 不再有第二个实现可选——静默继续跑只会让故障现场更难解释。
 * 错误文案直接指向真正的回退手段（回滚镜像/代码到 v1.0.x + 回滚数据卷）。
 */
function parseDriverModeSwitch(name: string, raw: string | undefined): boolean {
  const enabled = parseBool(name, raw, true);
  if (!enabled) {
    throw new Error(
      `[config] ${name}=false 已不再支持：v1 驱动已随 v2 切换移除（T18 单轨收口）；` +
        '回退请回滚镜像/代码到 v1.0.x（并一并回滚 opencode 数据卷——v2 启动时已就地迁移该卷）。',
    );
  }
  return enabled;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const workerToken = (env.X_WORKER_TOKEN ?? '').trim();
  if (!workerToken) {
    throw new Error(
      '[config] 缺少必填环境变量 X_WORKER_TOKEN（注册鉴权 token，对齐 X-Worker-Token header，见 .env.example）',
    );
  }

  const hostname = os.hostname();
  const workerId = (env.WORKER_ID ?? '').trim() || `w_${hostname}`;
  const workerName = (env.WORKER_NAME ?? '').trim() || hostname;
  const workspaceId = (env.WORKSPACE_ID ?? '').trim() || undefined;
  const joinToken = (env.WORKER_JOIN_TOKEN ?? '').trim() || undefined;
  const advertiseHostRaw = (env.WORKER_ADVERTISE_HOST ?? '').trim();
  // 未显式设置时自动探测本机非回环 IPv4 作为上报基址（detectLocalIPv4 失败/无命中回退
  // http://127.0.0.1——仅本机可访问，跨机 worker 场景由启动告警引导显式设置）。
  const detectedIPv4 = advertiseHostRaw ? undefined : detectLocalIPv4();

  // P1：引擎选择（env WORKER_ENGINE）。未知值在这里抛错 = 启动即失败，
  // 不静默回落 opencode（否则"切了引擎"在运维眼里是成功了、实际没变）。
  const engine = resolveWorkerEngine(env.WORKER_ENGINE);
  // Windows 原生 worker 首版只支持 opencode：dsh 在 win32 上的沙箱/flock/入口形态均未验证，
  // 放行只会让首版失败原因不可判定（见 assertEngineSupported 注释）。
  assertEngineSupported(engine, process.platform);

  return {
    workerToken,
    serverUrl: (env.SERVER_URL ?? '').trim() || 'http://localhost:3000',
    workerId,
    workerName,
    ...(workspaceId ? { workspaceId } : {}),
    ...(joinToken ? { joinToken } : {}),
    opencodeServePort: parseNonNegativeInt('OPENCODE_SERVE_PORT', env.OPENCODE_SERVE_PORT, 0),
    serverPassword: (env.OPENCODE_SERVER_PASSWORD ?? '').trim(),
    allowGeneratedPassword: parseBool(
      'OPENCODE_ALLOW_GENERATED_PASSWORD',
      env.OPENCODE_ALLOW_GENERATED_PASSWORD,
      false,
    ),
    opencodeV2Enabled: parseDriverModeSwitch(
      'OPENCODE_V2_ENABLED',
      env.OPENCODE_V2_ENABLED,
    ),
    // P1：引擎选择（env WORKER_ENGINE）。未知值在这里抛错 = 启动即失败，
    // 不静默回落 opencode（否则"切了引擎"在运维眼里是成功了、实际没变）。
    engine,
    // P4：dsh 引擎配置（仅在 engine=dsh 时使用；opencode 模式下这些字段被忽略）
    dshBin: (env.DSH_BIN ?? '').trim() || undefined,
    dshHome: (env.DSH_HOME_DIR ?? '').trim() || undefined,
    dshProvider: (env.DSH_PROVIDER ?? '').trim() || undefined,
    dshModel: (env.DSH_MODEL ?? '').trim() || undefined,
    dshApiKey: (env.DSH_API_KEY ?? '').trim() || undefined,
    dshBaseUrl: (env.DSH_BASE_URL ?? '').trim() || undefined,
    dshSessionHeader: (env.DSH_SESSION_HEADER ?? '').trim() || undefined,
    dshSessionHeaderValue: (env.DSH_SESSION_HEADER_VALUE ?? '').trim() || undefined,
    dshSystemPrompt: (env.DSH_SYSTEM_PROMPT ?? '') || undefined,
    heartbeatIntervalMs: parseNonNegativeInt('HEARTBEAT_INTERVAL_MS', env.HEARTBEAT_INTERVAL_MS, 10000),
    metricsEnabled: parseBool('WORKER_METRICS_ENABLED', env.WORKER_METRICS_ENABLED, true),
    metricsToken: (env.WORKER_METRICS_TOKEN ?? '').trim() || undefined,
    logLevel: (env.LOG_LEVEL ?? '').trim() || 'info',
    // WORK_DIR：env 显式值优先；缺省按平台给（win32 → %LOCALAPPDATA%\vteam-worker，
    // POSIX 保持 /data/vteam-worker）。见 defaultWorkDir 的平台差异说明。
    workDir: (env.WORK_DIR ?? '').trim() || defaultWorkDir(process.platform, env),
    gitSshKeyPath: (env.GIT_SSH_KEY_PATH ?? '').trim(),
    workerAdvertiseHost: advertiseHostRaw || (detectedIPv4 ? `http://${detectedIPv4}` : 'http://127.0.0.1'),
    inContainer: detectContainerized(),
    workerAdvertiseHostExplicit: advertiseHostRaw.length > 0,
    opencodeServeHostname: (env.OPENCODE_SERVE_HOSTNAME ?? '').trim() || '127.0.0.1',
    opencodeServeExtraArgs: parseServeExtraArgs(env.OPENCODE_SERVE_EXTRA_ARGS),
    autoUpgradeOpencode: parseBool(
      'WORKER_AUTO_UPGRADE_OPENCODE',
      env.WORKER_AUTO_UPGRADE_OPENCODE,
      true,
    ),
    defaultModelId: (env.WORKER_DEFAULT_MODEL ?? '').trim() || undefined,
    mcpUrl: (env.WORKER_MCP_URL ?? '').trim() || undefined,
    workerExecPort: parseNonNegativeInt('WORKER_EXEC_PORT', env.WORKER_EXEC_PORT, 4198),
    workerFirstTokenTimeoutMs: parseNonNegativeInt(
      'WORKER_FIRST_TOKEN_TIMEOUT_MS',
      env.WORKER_FIRST_TOKEN_TIMEOUT_MS,
      0,
    ),
    workerErrorPolicy:
      (env.WORKER_ERROR_POLICY ?? '').trim().toLowerCase() === 'abort' ||
      (env.WORKER_ERROR_POLICY ?? '').trim().toLowerCase() === 'legacy-abort'
        ? 'abort'
        : 'audit',
    workerMaxInstances: parsePositiveInt('WORKER_MAX_INSTANCES', env.WORKER_MAX_INSTANCES, 5),
    workerTotalTimeoutMs: parseNonNegativeInt(
      'WORKER_TOTAL_TIMEOUT_MS',
      env.WORKER_TOTAL_TIMEOUT_MS,
      0,
    ),
    standalone: parseBool('WORKER_STANDALONE', env.WORKER_STANDALONE, false),
    sessionMigrationEnabled: parseBool(
      'SESSION_MIGRATION_ENABLED',
      env.SESSION_MIGRATION_ENABLED,
      false,
    ),
    sessionExportMaxBytes: parsePositiveInt(
      'SESSION_EXPORT_MAX_BYTES',
      env.SESSION_EXPORT_MAX_BYTES,
      50 * 1024 * 1024,
    ),
    sessionTransferTimeoutMs: parsePositiveInt(
      'SESSION_TRANSFER_TIMEOUT_MS',
      env.SESSION_TRANSFER_TIMEOUT_MS,
      120_000,
    ),
    isolationScope: resolveIsolationScope(env),
  };
}
