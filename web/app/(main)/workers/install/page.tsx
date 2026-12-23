"use client";

/**
 * 新增 Worker 安装向导页（Phase 5 F1 2A：worker-install 原型迁移）
 * =====================================================
 * 保真迁移自 docs/agent-platform/prototypes/worker-install/index.tsx（07 篇 11.2 / 11.4）。
 * 导航由 AppShell（app/(main)/layout.tsx）提供（NavTopBar + NavDock + CmdKPanel），本页仅渲染内容区。
 *
 * - 3 步安装向导：① 基础配置（serverUrl / workerId / 能力声明）→ ② 安装方式（curl / docker 双 Tab）
 *   → ③ 安装命令（mono 深色底 + 复制）+ 步骤说明；底部完成 / 取消 + 入池提示。
 * - 受控输入动态拼接命令（对齐原型：curl 一键脚本 / docker 环境变量注入）。
 * - curl 下载地址动态化：脚本由控制面 web 静态服务提供（/install-worker.sh），下载 URL 与
 *   serverUrl 默认值均取当前页面访问地址（window.location.origin，挂载后填充避免 SSR mismatch）——
 *   不再硬编码 example 地址。
 * - 真实默认值（MOCK-03）：opencode 版本默认 **latest**（npm 包 @opencode/cli 的 latest 标签
 *   = 最新已发布的 v2；curl 脚本路径据此安装）。下拉里另保留两个可复现的具体版本：2.0.32
 *   （= worker/Dockerfile 的 ARG OPENCODE_CLI_SPEC 锁版，镜像路径用的就是它）与 2.0.28（实测版本）。
 *   ⚠️ 两条安装路径可能落在不同 opencode 版本上：脚本跟 latest、docker 跟镜像内置的 2.0.32；
 *   但 v1 的 npm 包 opencode-ai 已冻结在 1.19.3、永远到不了 v2，而 worker 启动期版本闸门要求
 *   主版本 ≥ 2——选 v1 会让 worker 启动即判死（安装脚本另有一道 ≥3 的硬闸，详见 install-worker.sh）；
 *   workerId 初始随机生成（worker-XX，与「重新生成」按钮同源逻辑，替代示例值 worker-05）。
 * - 纯静态展示（不执行真实安装）；复制按钮为唯一增强交互：navigator.clipboard 写剪贴板
 *   （原型"复制"占位语义），失败静默降级。
 * - data-testid 与原型一致（20 个）：worker-install-root/install-wizard/install-config/
 *   server-url-input/worker-id-input/regenerate-worker-id-button/capability-config/
 *   advertise-host-input/serve-hostname-input/mcp-url-input/
 *   install-method-section/install-method-tabs/install-method-tab/install-command-section/
 *   install-command/copy-command-button/install-steps/install-footer/
 *   install-confirm-button/install-cancel-button。
 *
 * - 网络可达性（可选）：外部/跨机 worker 专用参数（--advertise-host / --serve-hostname / --mcp-url），
 *   --advertise-host 只需填 IP（http:// 与端口由脚本/worker 自动处理；不填则 worker 自动探测本机 IP）；
 *   空值不拼接，集群内/本机 worker 无需配置；详见 worker install-worker.sh。
 *
 * - docker 路径的镜像引用可编辑（③ 的「worker 镜像」字段，缺省 guojongg/vteam-worker:latest）：
 *   内网机器常拉不到 Docker Hub；且镜像必须是含 opencode v2 适配的构建——latest 自 v1.1.0 起已带
 *   v2 适配，v1.0.x 各 tag 仍是 v1 worker（v1 worker + v1 opencode CLI），与 v2 控制面不兼容。
 */
import { useEffect, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { useAuthStore } from "@/lib/stores/authStore";
import { isPlatformAdmin } from "@/lib/permissions";
import {
  neutral,
  roleText,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 安装方式 */
/** 安装方式：curl（Linux/macOS 一键脚本）/ docker（容器）/ powershell（Windows 原生，M1 新增） */
type InstallMethod = "curl" | "docker" | "powershell";

/**
 * Worker 标识的**缺省语义 = 留空，由 worker 自己用主机名**。
 *
 * ── 为什么不再随机生成 `worker-XX`（2026-11-21 实测事故）────────────────
 * 随机 id 会被写进安装命令（`--worker-id worker-42`），从而**覆盖** worker 侧
 * `w_${hostname}` 的缺省值。后果：同一台机器重装/升级后若随机到不同 id，
 * 控制面就多出一个新 worker，**旧记录留在列表里变 offline**（用户实测：
 * 升级后新老两个节点并存，同主机名）。
 *
 * 而主机名天然满足"一台机器一个标识"，且重装/升级**天然稳定**（id 不变 ⇒
 * 是更新而非新增）。所以缺省留空最稳；需要特殊命名时再手填。
 *
 * 返回值：用户填了就用 fill；空串 ⇒ 命令里**不带** worker-id 参数。
 */
function workerIdArgs(fill: string, flag: "--worker-id" | "-WorkerId"): string {
  const v = fill.trim();
  return v === "" ? "" : ` ${flag} ${v}`;
}

/**
 * 清洗用户输入的 IP 地址（trim → 去协议 → 去路径 → 去端口）。
 * 支持脏值输入（用户手滑填了完整 URL），输出纯净 IP。
 *
 * IPv6 例外：`[::1]` 或 `[2001:db8::1]` 保留方括号（CLI 期望 `[addr]`）。
 *
 * @example
 * sanitizeIp("  http://192.168.1.100:8080/path  ") // "192.168.1.100"
 * sanitizeIp("https://[::1]:9090")                  // "[::1]"
 * sanitizeIp("10.0.0.1")                           // "10.0.0.1"
 * sanitizeIp("")                                    // ""
 */
function sanitizeIp(raw: string): string {
  let ip = raw.trim();
  if (!ip) return "";

  // 去掉协议前缀（http:// 或 https://）
  ip = ip.replace(/^https?:\/\//i, "");

  // 去掉路径（第一个 / 后截断）
  const slashIdx = ip.indexOf("/");
  if (slashIdx !== -1) ip = ip.slice(0, slashIdx);

  // IPv6 用方括号包裹 → 保留 [addr]，去掉端口
  const bracketOpen = ip.indexOf("[");
  const bracketClose = ip.indexOf("]");
  if (bracketOpen !== -1 && bracketClose !== -1) {
    // 取 [addr] 内容，丢弃 ] 后的 :port
    ip = ip.slice(bracketOpen, bracketClose + 1);
  } else {
    // IPv4 或裸 IPv6：去掉端口（最后一个 : 后是端口）
    const lastColon = ip.lastIndexOf(":");
    if (lastColon !== -1) {
      // 确认 : 后面全是数字（端口），而非 IPv6 内部的冒号
      const afterColon = ip.slice(lastColon + 1);
      if (/^\d+$/.test(afterColon)) {
        ip = ip.slice(0, lastColon);
      }
    }
  }

  return ip;
}

/** 表单字段行：标签 + 说明 + 输入槽（原型 FieldRow） */
function FieldRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.xs + 2 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>{label}</span>
        {hint && <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/** 输入框统一样式（原型 inputStyle） */
const inputStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: `${space.sm}px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
  fontSize: fontSize.md,
  fontFamily: fontFamily.mono,

};

/** 步骤编号圆点（① ② ③，原型同款蓝阶） */
function StepBadge({ index }: { index: number }) {
  return (
    <span
      aria-hidden
      style={{
        width: 24,
        height: 24,
        borderRadius: "50%",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
        color: "var(--color-accent-text)",
        fontSize: fontSize.md,
        fontWeight: 700,
      }}
    >
      {index}
    </span>
  );
}

/** 命令展示区：浅色 mono 底 + 复制按钮（install-command / copy-command-button） */
function CommandBlock({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const handleCopy = async () => {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <div
      data-testid="install-command"
      style={{
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: space.md,
        padding: `${space.md}px ${space.lg}px`,
        borderRadius: radius.md,
        backgroundColor: neutral[100],
        border: `1px solid ${neutral[200]}`,
        boxShadow: shadow.md,
      }}
    >
      <span aria-hidden style={{ color: roleText.developer, fontSize: fontSize.lg, lineHeight: 1, flexShrink: 0 }}>
        $
      </span>
      <code
        style={{
          flex: 1,
          minWidth: 0,
          color: neutral[800],
          fontSize: fontSize.md,
          fontFamily: fontFamily.mono,
          lineHeight: 1.6,
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
        }}
      >
        {command}
      </code>
      <button
        type="button"
        data-testid="copy-command-button"
        data-method="current"
        aria-label="复制安装命令"
        onClick={handleCopy}
        style={{
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          gap: space.xs,
          padding: `${space.xs}px ${space.md}px`,
          borderRadius: radius.md,
          border: `1px solid ${neutral[200]}`,
          backgroundColor: copied ? "rgba(16,185,129,0.10)" : neutral[50],
          color: copied ? "var(--color-success-text)" : neutral[600],
          fontSize: fontSize.sm,
          cursor: "pointer",
          fontFamily: fontFamily.body,
        }}
      >
        <span aria-hidden>⧉</span>
        {copied ? "已复制" : "复制"}
      </button>
      {copyFailed && (
        <span
          data-testid="copy-command-error"
          role="alert"
          style={{
            flexBasis: "100%",
            fontSize: fontSize.xs,
            color: "var(--color-danger-text)",
            lineHeight: 1.6,
          }}
        >
          复制失败（浏览器未授权剪贴板），请手动选中上方命令复制。
        </span>
      )}
    </div>
  );
}

/** 安装步骤说明条（3 步，install-steps） */
function InstallSteps({ steps }: { steps: string[] }) {
  return (
    <div data-testid="install-steps" style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
      {steps.map((step, idx) => (
        <div key={idx} style={{ display: "flex", alignItems: "flex-start", gap: space.md }}>
          <span
            aria-hidden
            style={{
              flexShrink: 0,
              width: 22,
              height: 22,
              borderRadius: "50%",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
              border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
              color: "var(--color-accent-text)",
              fontSize: fontSize.sm,
              fontWeight: 600,
              marginTop: 1,
            }}
          >
            {idx + 1}
          </span>
          <span style={{ fontSize: fontSize.md, color: neutral[600], lineHeight: 1.6 }}>{step}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------ 页面主组件（AppShell 内容区） ------------------------------ */

export default function WorkerInstallPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);

  /* 安装方式 Tab（受控） */
  const [method, setMethod] = useState<InstallMethod>("curl");

  /* 当前页面访问地址（origin）：挂载后填充（SSR 首帧不可读 window，避免 hydration mismatch），
     curl 下载 URL 与 serverUrl 默认值的数据源 */
  const [pageOrigin, setPageOrigin] = useState("");
  useEffect(() => {
    setPageOrigin(window.location.origin);
  }, []);

  /* 参数配置（受控，动态拼接到命令展示） */
  /* 工作空间归属：worker 必须注册到指定空间；非默认空间额外需要「空间加入码」 */
  type InstallWorkspace = { id: string; name: string; isSystem: boolean };
  const [workspaces, setWorkspaces] = useState<InstallWorkspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState("");
  const [joinToken, setJoinToken] = useState("");
  const [joinTokenBusy, setJoinTokenBusy] = useState(false);
  const [joinTokenError, setJoinTokenError] = useState<string | null>(null);

  const [serverUrl, setServerUrl] = useState("");
  const [workerId, setWorkerId] = useState("");
  /** 空间注册令牌（单令牌模式）：一个 token 即代表一个空间，注册/运行期都用它。 */

  const [concurrency, setConcurrency] = useState(8);
  /** docker 执行端点端口（WORKER_EXEC_PORT / -p）：同机多容器必须不同，否则宿主机端口冲突且控制面都拨到同一端口。 */
  const [dockerExecPortInput, setDockerExecPortInput] = useState("4198");
  /** docker 持久化目录与资源限制（空 = 自动命名卷 / 不限制）。 */
  const [dockerDataDir, setDockerDataDir] = useState("");
  const [dockerCpuLimit, setDockerCpuLimit] = useState("4");
  const [dockerMemoryLimit, setDockerMemoryLimit] = useState("8g");
  const [dockerPidsLimit, setDockerPidsLimit] = useState("512");
  /* opencode 版本（curl 脚本路径）：缺省 **latest** = npm 包 @opencode/cli 的 latest 标签
     （最新已发布的 v2）——跟随上游发布，避免把裸机安装钉死在两个硬编码版本上；
     需要可复现时在下拉里选具体版本（2.0.32 = 镜像锁版 / 2.0.28 = 实测版本）。
     ⚠️ v1 的 npm 包 opencode-ai 冻结在 1.19.3（永不到 v2），worker 启动期版本闸门要求主版本 ≥ 2
     → 选 v1 会让 worker 启动即判死；≥3 会被 install-worker.sh 硬失败拦下（worker 驱动只验证过 v2）。
     ℹ️ docker 路径不受本选择影响：镜像内 opencode 由构建期 OPENCODE_CLI_SPEC 锁死为 2.0.32。 */

  /* worker 镜像（docker 路径专用）：完整镜像引用（仓库 + tag），可编辑。
     缺省 = Docker Hub 上发布流水线推送的 guojongg/vteam-worker:latest
     （.github/workflows/release-images.yml 的 IMAGE_NAMESPACE: guojongg；原写死的
     ketaops/opencode-worker 在 Docker Hub 上不存在，docker run 直接拉取失败）。
     内网机器常拉不到 Docker Hub → 需改填内网仓库（docker-hosted.ketaops.cc /
     docker-release.ketaops.cc / chart 缺省 docker.ketaops.cc），故做成可编辑字段。
     ⚠️ 镜像必须含 opencode v2 适配：latest 自 v1.1.0 起已带 v2 适配；v1.0.x 各 tag 仍是 v1 worker
     （v1 worker + v1 opencode CLI），与 v2 控制面不兼容（见 dockerSteps 的告警）⇒ 勿钉 v1.0.x tag。 */
  const [workerImage, setWorkerImage] = useState("guojongg/vteam-worker:latest");
  /** dsh 镜像（引擎选 dsh 时 docker 路径用；Dockerfile.dsh 构建，含 node 24 + dsh CLI + bubblewrap）。 */
  const [workerDshImage, setWorkerDshImage] = useState("guojongg/vteam-worker-dsh:latest");

  /* 网络可达性（可选）：外部/跨机 worker 专用，空值不拼接命令——集群内/本机无需配置 */
  const [advertiseHost, setAdvertiseHost] = useState("");
  /**
   * 执行引擎：opencode（缺省）/ dsh。dsh 需要 Node 24 + dsh CLI + bubblewrap（脚本自动装）。
   * ⚠️ **模型路由与凭据不在安装时填**：provider 的 baseUrl / 请求头 / API key 都由控制面
   * 「模型管理」统一维护，worker 启动后经凭据下发拿到（dsh 的 apiKeyEnv 机制）。
   */
  const [engine, setEngine] = useState<"opencode" | "dsh">("opencode");
  const [mcpUrl, setMcpUrl] = useState("");

  /* serverUrl 初始值：页面 origin 但端口 13001(web)→13000(server)修正——worker 须直连 server，
     跟随 web origin 会连错（compose 反代架构）；用户可手动修改 */
  useEffect(() => {
    setServerUrl((cur) => {
      if (cur) return cur;
      try {
        const u = new URL(pageOrigin);
        if (u.port === "13001") u.port = "13000";
        return u.toString().replace(/\/$/, "");
      } catch {
        return pageOrigin;
      }
    });
  }, [pageOrigin]);

  /* MCP 地址默认值 = **控制面 server 地址** + /api/v1/platform-mcp（内置 MCP 入口；可手动改）。
     为什么不用 pageOrigin（web 地址）：worker 的 SERVER_URL 指向 server，MCP 也应由 worker 直连
     server；web origin 只在控制面本机/反代场景可达（远程 Windows 上 127.0.0.1 是它自己）。
     注意：serverUrl 由 pageOrigin 推导（13001→13000），所以本 effect 依赖 serverUrl。 */
  useEffect(() => {
    if (serverUrl) {
      setMcpUrl((cur) => cur || `${serverUrl}/api/v1/platform-mcp`);
    }
  }, [serverUrl]);

  /* workerId **缺省留空**（空 = 由 worker 用主机名，见 workerIdArgs 注释）。
     不再随机生成：随机 id 会覆盖主机名缺省值，导致重装/升级后同机器变成"新节点"。 */

  /* 工作空间列表：平台管理员可看全部空间；空间管理员/成员只看自己加入的空间。
     默认选中当前空间；非默认空间需要 worker 加入码（register 时服务端强制校验）。 */
  const platformAdmin = isPlatformAdmin(user?.permissions ?? {});
  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = platformAdmin
          ? await api.get<InstallWorkspace[]>("/workspaces/all")
          : await api.get<InstallWorkspace[]>("/workspaces");
        if (cancelled) return;
        const active = (Array.isArray(rows) ? rows : []).filter(
          (w) => !("status" in w) || (w as { status?: string }).status === "active",
        );
        setWorkspaces(active);
        setWorkspaceId((cur) => cur || user.currentWorkspaceId || active[0]?.id || "");
      } catch {
        /* 列表拉取失败：保留手填/默认空间语义 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id, user?.currentWorkspaceId, platformAdmin]);

  /** 签发/重新签发空间加入码（POST /workspaces/:id/worker-token；owner/admin 或平台管理员）。 */
  const issueJoinToken = async (wsId: string) => {
    setJoinTokenBusy(true);
    setJoinTokenError(null);
    try {
      const r = await api.post<{ joinToken: string }>(
        `/workspaces/${wsId}/worker-token`,
      );
      setJoinToken(r.joinToken);
    } catch (err) {
      setJoinToken("");
      setJoinTokenError(
        err instanceof Error ? err.message : "加入码签发失败（需空间管理员权限）",
      );
    } finally {
      setJoinTokenBusy(false);
    }
  };

  /* 选择空间后自动签发「空间注册令牌」：token 即代表空间（默认空间同样适用），
     安装命令只需一个 X_WORKER_TOKEN，不再需要 WORKSPACE_ID / WORKER_JOIN_TOKEN。 */
  useEffect(() => {
    if (!workspaceId) {
      setJoinToken("");
      setJoinTokenError(null);
      return;
    }
    void issueJoinToken(workspaceId);
  }, [workspaceId]);

  /* 两种安装方式的命令；curl 下载地址 = 当前 origin + /install-worker.sh。
     token 非空时追加 --token，保证复制命令即可完整安装（脚本自动写入 X_WORKER_TOKEN）；
     --advertise-host 传入经 sanitizeIp 清洗的纯 IP，脚本自动补 http:// 前缀。
     docker 命令：v2 下控制面只连 worker 的**执行端点**（capabilities.execPort，缺省 4198），
     不连 opencode serve ⇒ 发布 4198:4198，serve 只在容器内用（不映射宿主机）；
     X_WORKER_TOKEN（注册鉴权）与 OPENCODE_SERVER_PASSWORD（v2 serve 恒开鉴权）均为必填，
     后者用 openssl rand 现场生成，避免把口令写死进页面。
     并发上限注入 WORKER_MAX_INSTANCES（worker 侧真实读取的变量，随注册上报 capabilities.maxInstances；
     旧的 CONCURRENCY 环境变量 worker 根本不读）；镜像引用取自「worker 镜像」字段
     （缺省 guojongg/vteam-worker:latest，可改内网仓库）。 */
  /**
   * 页面是否用回环地址打开（127.0.0.1 / localhost / [::1]）。
   * 是的话生成的命令里所有地址都是回环地址 ⇒ 只适用于「控制面本机装 worker」；
   * 给远程 Windows 安装必须换成控制面局域网 IP（否则 Windows 会把 127.0.0.1 当成它自己）。
   */
  const isLoopbackOrigin = (() => {
    if (!pageOrigin) return false;
    try {
      const host = new URL(pageOrigin).hostname;
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  })();

  const isDsh = engine === "dsh";
  /** dsh 只需要声明引擎本身；模型路由/凭据由控制面「模型管理」下发，不在这里拼。 */
  const dshCurlArgs = "";
  const dshDockerEnv = "-e WORKER_ENGINE=dsh";

  /** docker 执行端口（1-65535）；非法输入回落 4198，避免生成不可执行命令。 */
  const dockerExecPortRaw = dockerExecPortInput.trim();
  const dockerExecPortNum = /^\d+$/.test(dockerExecPortRaw)
    ? Number(dockerExecPortRaw)
    : NaN;
  const dockerExecPortValid =
    Number.isInteger(dockerExecPortNum) &&
    dockerExecPortNum >= 1 &&
    dockerExecPortNum <= 65535;
  const dockerExecPort = dockerExecPortValid ? dockerExecPortNum : 4198;
  const workerIdTrimmed = workerId.trim();
  const serverUrlValid = (() => {
    try {
      const u = new URL(serverUrl.trim());
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  })();
  const workerIdValid =
    workerIdTrimmed === "" || /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(workerIdTrimmed);
  /* 容器名：填了 Worker 标识用标识；留空时用端口后缀，避免多个空标识容器同名（端口本身也必须不同）。 */
  const dockerContainerSuffix =
    workerIdTrimmed !== "" ? workerIdTrimmed : `p${dockerExecPort}`;

  /* docker 持久化挂载：
     - 未填宿主机目录 → 按 Worker 标识/执行端口生成稳定命名卷（容器删除重建后仍保留数据）
     - 填了宿主机目录 → 绑定挂载 <dir>/work、<dir>/home（dsh 另加 <dir>/dsh-home）
     挂载点与 compose / k8s 对齐：/data/vteam-worker（工作目录）、/root（opencode.db/auth/浏览器状态）、
     dsh 的 /data/dsh-home（DSH_HOME_DIR）。 */
  const dockerVolumeKey =
    dockerContainerSuffix.replace(/[^a-zA-Z0-9_.-]/g, "-") || "default";
  const dockerDataDirRaw = dockerDataDir.trim().replace(/\/+$/, "");
  const dockerVolumeFlags = [
    dockerDataDirRaw
      ? `${dockerDataDirRaw}/work:/data/vteam-worker`
      : `vteam-worker-${dockerVolumeKey}-work:/data/vteam-worker`,
    dockerDataDirRaw
      ? `${dockerDataDirRaw}/home:/root`
      : `vteam-worker-${dockerVolumeKey}-home:/root`,
    ...(isDsh
      ? [
          dockerDataDirRaw
            ? `${dockerDataDirRaw}/dsh-home:/data/dsh-home`
            : `vteam-worker-${dockerVolumeKey}-dsh-home:/data/dsh-home`,
        ]
      : []),
  ]
    .map((mount) => ` -v ${mount}`)
    .join("");

  /* docker 资源限制（CPU/内存/PID）：留空 = 不限制；非法输入提示并按“不限制”处理。 */
  const dockerCpuRaw = dockerCpuLimit.trim();
  const dockerCpuValid =
    dockerCpuRaw === "" ||
    (/^\d+(?:\.\d+)?$/.test(dockerCpuRaw) && Number(dockerCpuRaw) > 0);
  const dockerMemoryRaw = dockerMemoryLimit.trim();
  const dockerMemoryValid =
    dockerMemoryRaw === "" ||
    (/^\d+(?:\.\d+)?(?:[bkmg]b?)?$/i.test(dockerMemoryRaw) &&
      Number.parseFloat(dockerMemoryRaw) > 0);
  const dockerPidsRaw = dockerPidsLimit.trim();
  const dockerPidsValid =
    dockerPidsRaw === "" ||
    (/^\d+$/.test(dockerPidsRaw) && Number(dockerPidsRaw) > 0);
  const dockerResourceFlags =
    (dockerCpuValid && dockerCpuRaw !== "" ? ` --cpus=${dockerCpuRaw}` : "") +
    (dockerMemoryValid && dockerMemoryRaw !== ""
      ? ` --memory=${dockerMemoryRaw}`
      : "") +
    (dockerPidsValid && dockerPidsRaw !== ""
      ? ` --pids-limit=${dockerPidsRaw}`
      : "");

  /* 单令牌模式：空间由 X_WORKER_TOKEN 反查，安装命令不再出现 WORKSPACE_ID / WORKER_JOIN_TOKEN */

  const curlCommand = isDsh
    ? `curl -fsSL ${pageOrigin}/install-worker.sh | bash -s -- --server ${serverUrl} --engine dsh ${workerIdArgs(workerId, "--worker-id")} --concurrency ${concurrency}${dshCurlArgs}${joinToken ? ` --token ${joinToken}` : ""}${advertiseHost ? ` --advertise-host http://${sanitizeIp(advertiseHost)}` : ""}${mcpUrl ? ` --mcp-url ${mcpUrl}` : ""}`
    : `curl -fsSL ${pageOrigin}/install-worker.sh | bash -s -- --server ${serverUrl} ${workerIdArgs(workerId, "--worker-id")} --concurrency ${concurrency}${joinToken ? ` --token ${joinToken}` : ""}${advertiseHost ? ` --advertise-host http://${sanitizeIp(advertiseHost)}` : ""}${mcpUrl ? ` --mcp-url ${mcpUrl}` : ""}`;
  // `--init`：容器 PID1 必须当 reaper。node 直接当 PID1 时不回收 reparent 到 PID1 的
  // 孤儿孙进程 ⇒ agent-browser/Chrome 每次浏览器操作留下 ~20 个 Z 僵尸（PPID=1）。
  // 镜像内已有 tini ENTRYPOINT 双保险；这里显式加 --init，旧镜像/自定义 entrypoint 也不复发。
  /* 始终显式写 -e WORKER_ID=：镜像 Dockerfile 内置了默认 WORKER_ID=w_keta-worker，
     留空不写会被所有容器共用（后注册的 upsert 覆盖前一个）；显式传空串则 worker 回落
     容器 hostname（每容器唯一）。填了标识则按标识注册，便于同机多容器区分/重建保号。 */
  const dockerCommand = isDsh
    ? `docker run -d --init --restart unless-stopped --name dsh-worker-${dockerContainerSuffix}${dockerResourceFlags}${dockerVolumeFlags} -e SERVER_URL=${serverUrl} -e WORKER_ID=${workerIdTrimmed} -e WORKER_MAX_INSTANCES=${concurrency}${joinToken ? ` -e X_WORKER_TOKEN=${joinToken}` : ""} ${dshDockerEnv} -e WORKER_EXEC_PORT=${dockerExecPort} -p ${dockerExecPort}:${dockerExecPort}${advertiseHost ? ` -e WORKER_ADVERTISE_HOST=http://${sanitizeIp(advertiseHost)}` : ""} ${workerDshImage}`
    : `docker run -d --init --restart unless-stopped --name opencode-worker-${dockerContainerSuffix}${dockerResourceFlags}${dockerVolumeFlags} -e SERVER_URL=${serverUrl} -e WORKER_ID=${workerIdTrimmed} -e WORKER_MAX_INSTANCES=${concurrency}${joinToken ? ` -e X_WORKER_TOKEN=${joinToken}` : ""} -e OPENCODE_SERVER_PASSWORD=$(openssl rand -hex 32) -e WORKER_EXEC_PORT=${dockerExecPort} -p ${dockerExecPort}:${dockerExecPort}${advertiseHost ? ` -e WORKER_ADVERTISE_HOST=http://${sanitizeIp(advertiseHost)}` : ""} ${workerImage}`;

  /**
   * Windows 原生安装命令（M1）。
   *
   * 形态：先下载 install-worker.ps1 到 %TEMP%，再用 `-File` 执行（显式参数、可复查、失败有行号）。
   * 不用 `irm | iex`：iex 无法安全传参、EDR 对远程 IEX 高度敏感、且无法校验下载物。
   *
   * 参数名与 web/public/install-worker.ps1 严格对齐：
   *   -Server/-SrcUrl/-WorkerId/-Concurrency/-Token/-AdvertiseHost/-McpUrl
   * `-SrcUrl` 显式取**当前 web origin**（不是 SERVER_URL）：worker-src.tar.gz 由 web 静态服务提供，
   * 集群内 server 与 web 可能是两个端口/域名（Linux 脚本从 SERVER_URL 推导的坑，Windows 版不继承）。
   * PowerShell 单引号字符串按 PS 规则转义（' → ''），避免 token/URL 里的特殊字符破坏命令。
   */
  const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const windowsSrcUrl = `${pageOrigin}/worker-src.tar.gz`;
  const windowsCommand = [
    `Invoke-WebRequest -UseBasicParsing ${psQuote(`${pageOrigin}/install-worker.ps1`)} -OutFile "$env:TEMP\\install-worker.ps1"`,
    `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\install-worker.ps1" -Server ${psQuote(serverUrl)} -SrcUrl ${psQuote(windowsSrcUrl)} ${workerId.trim() === "" ? "" : `-WorkerId ${psQuote(workerId)}`} -Concurrency ${concurrency}${joinToken ? ` -Token ${psQuote(joinToken)}` : ""}${advertiseHost ? ` -AdvertiseHost ${psQuote(sanitizeIp(advertiseHost))}` : ""}${mcpUrl ? ` -McpUrl ${psQuote(mcpUrl)}` : ""}`,
  ].join("; ");

  const command =
    method === "curl" ? curlCommand : method === "docker" ? dockerCommand : windowsCommand;

  const curlSteps = [
    "在目标机器执行右侧 curl 命令（脚本写入空间注册令牌；无需控制面反向可达）",
    "脚本自动装 Node / opencode CLI v2，下载 worker 发布包并写 .env（含随机 serve 密码），随后注册入池",
    "控制面只拨 worker 的执行端点 <上报主机>:4198；外部机器请填写「上报 IP」",
  ];

  const curlDshSteps = [
    "在目标机器用普通用户执行命令（不要 root：bwrap 走特权路径会失败）",
    "脚本自动装 Node ≥ 24.9、dsh CLI、bubblewrap，并给全局 dsh 打「bwrap 不挂 /proc」补丁",
    "模型与凭据由控制面下发，无需填写；注册后控制面直连 <上报主机>:4198",
  ];

  const dockerSteps = [
    "先填「上报 IP」（宿主机 IP）+ SERVER_URL 不要留 127.0.0.1：否则注册成功但控制面拨不到执行端点",
    `在目标机器执行 docker run 命令（镜像需含 opencode v2 适配，≥ v1.1.0；-p ${dockerExecPort}:${dockerExecPort}、持久化 -v 挂载与资源限制参数已含在命令里）`,
    "容器读取 SERVER_URL / WORKER_ID / WORKER_EXEC_PORT / X_WORKER_TOKEN（空间注册令牌）后注册入池：空间由令牌反查；工作目录 /data/vteam-worker、HOME /root 已挂载持久卷；同机多容器请为每个容器填不同「Worker 标识」「执行端口」（如 4198、4199）与数据目录/命名卷",
  ];

  const dockerDshSteps = [
    "先填「上报 IP」（宿主机 IP）：容器内自动探测的是容器 IP，控制面连不上 ⇒ 会表现为注册成功但派发 fetch failed",
    `在目标机器执行 docker run 命令（镜像缺省 vteam-worker-dsh，已内置沙箱补丁）；容器需把 ${dockerExecPort} 映射到宿主机（命令里已有 -p ${dockerExecPort}:${dockerExecPort}），并已挂载 /data/vteam-worker、/data/dsh-home、/root 持久卷`,
    "只带 WORKER_ENGINE=dsh 即可：模型与凭据由控制面下发、按任务派发；同机多容器同样需不同 Worker 标识与执行端口",
  ];

  const windowsSteps = [
    "以「管理员身份」打开 Windows PowerShell（注册服务 + 放行防火墙需要管理员；只前台试用可加 -NoService -NoFirewall 并用普通用户）",
    "执行右侧命令：脚本自举便携 Node / opencode v2，下载 worker 发布包，生成 .env（含随机 serve 密码）并注册 Windows 服务 vteam-worker（WinSW 2.12 主选、计划任务回退）",
    "多网卡 / WSL2 / Hyper-V / Docker Desktop 机器请在「上报 IP」填控制面可达的物理网卡地址；控制面只拨 <上报主机>:4198（本页 Windows 首版仅支持 opencode，dsh 不可用）",
  ];

  const steps =
    method === "curl"
      ? isDsh
        ? curlDshSteps
        : curlSteps
      : method === "docker"
        ? isDsh
          ? dockerDshSteps
          : dockerSteps
        : windowsSteps;

  /* Tab 配置 */
  const methods: { key: InstallMethod; label: string; icon: string; desc: string }[] = [
    { key: "curl", label: "curl 命令安装", icon: "⌥", desc: "一键脚本 · 适合裸机 / 已有环境" },
    { key: "docker", label: "docker 容器安装", icon: "▣", desc: "容器化 · 隔离与版本可回滚" },
    { key: "powershell", label: "Windows PowerShell", icon: "❖", desc: "Windows 原生 · 服务化/开机自启（预览）" },
  ];

  return (
    <div
      data-testid="worker-install-root"
      style={{
        flex: 1,
        minHeight: 0,
        position: "relative",
        display: "flex",
        flexDirection: "column",
        overflowY: "auto",
        padding: `${space.xl}px ${space.xl}px ${space.xl}px 0`,
        backgroundColor: neutral[50],
        fontFamily: fontFamily.body,
      }}
    >
      {/* 内容区：居中向导卡片 */}
      <main style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        <div
          style={{
            maxWidth: 720,
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: space.xl,
          }}
        >
          {/* 向导卡片 */}
          <div
            data-testid="install-wizard"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: space.lg,
              padding: `${space.xl}px`,
              borderRadius: radius.lg,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
              boxShadow: shadow.md,
              ...baseFont,
            }}
          >
            {/* ① 基础配置 */}
            <section data-testid="install-config" style={{ display: "flex", flexDirection: "column", gap: space.md }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <StepBadge index={1} />
                <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>
                  基础配置
                </span>

              </div>

              <FieldRow
                label="执行引擎（engine）"
                hint={
                  method === "powershell"
                    ? "Windows 原生首版仅支持 opencode（dsh 的 Linux 沙箱链在 Windows 不可用，启动即报错）"
                    : "opencode = 现有引擎（光/容器镜像 vteam-worker）；dsh = DeepSeek Harness 引擎（镜像 vteam-worker-dsh，需 Node ≥ 24）"
                }
              >
                <div data-testid="engine-select" style={{ display: "flex", gap: space.sm }}>
                  {([
                    { key: "opencode" as const, label: "opencode（缺省）", desc: "opencode CLI v2" },
                    { key: "dsh" as const, label: "dsh", desc: "DeepSeek Harness" },
                  ]).map((item) => {
                    const active = engine === item.key;
                    // Windows 原生安装只支持 opencode（dsh 的 Linux 沙箱链在 Windows 不可用）
                    const disabled = method === "powershell" && item.key === "dsh";
                    return (
                      <button
                        key={item.key}
                        type="button"
                        data-engine={item.key}
                        data-active={active ? "true" : "false"}
                        data-disabled={disabled ? "true" : "false"}
                        disabled={disabled}
                        title={disabled ? "Windows 原生首版仅支持 opencode 引擎" : undefined}
                        onClick={() => {
                          if (!disabled) setEngine(item.key);
                        }}
                        style={{
                          flex: 1,
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "flex-start",
                          gap: 2,
                          padding: `${space.sm}px ${space.md}px`,
                          borderRadius: radius.md,
                          border: `1px solid ${active ? "var(--color-accent-text)" : neutral[200]}`,
                          backgroundColor: active ? "color-mix(in srgb, var(--color-primary) 10%, transparent)" : "var(--color-surface)",
                          color: active ? "var(--color-accent-text)" : neutral[700],
                          fontSize: fontSize.md,
                          cursor: disabled ? "not-allowed" : "pointer",
                          opacity: disabled ? 0.5 : 1,
                          fontFamily: fontFamily.body,
                          textAlign: "left",
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{item.label}</span>
                        <span style={{ fontSize: fontSize.xs, color: active ? "var(--color-accent-text)" : neutral[500] }}>{item.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </FieldRow>

              <FieldRow label="控制面地址" hint="worker 直连 server 的地址（已自动填本机 origin）">
                <input
                  data-testid="server-url-input"
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  spellCheck={false}
                  style={
                    serverUrlValid
                      ? inputStyle
                      : { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                  }
                />
                {!serverUrlValid && (
                  <span
                    data-testid="server-url-hint"
                    style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}
                  >
                    控制面地址需为 http(s):// 开头的完整地址（如 http://192.168.1.10:13000）。
                  </span>
                )}
              </FieldRow>

              <FieldRow
                label="Worker 标识"
                hint={
                  method === "docker"
                    ? "同机多容器必须填且唯一（留空 = 用容器 hostname，重建容器会变新节点）"
                    : "留空 = 用主机名（推荐：同机器重装/升级后仍是同一节点）"
                }
              >
                <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                  <input
                    data-testid="worker-id-input"
                    value={workerId}
                    onChange={(e) => setWorkerId(e.target.value)}
                    placeholder={
                      method === "docker"
                        ? "如 worker-1（同机多容器填不同值）"
                        : `留空 = 使用主机名（如 w_${"<hostname>"}）`
                    }
                    spellCheck={false}
                    style={
                      workerIdValid
                        ? { ...inputStyle, flex: 1 }
                        : { ...inputStyle, flex: 1, borderColor: "rgba(217,119,6,0.55)" }
                    }
                  />
                </div>
                {!workerIdValid && (
                  <span
                    data-testid="worker-id-hint"
                    style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}
                  >
                    Worker 标识仅支持字母、数字、下划线、中划线和点，且需以字母或数字开头。
                  </span>
                )}
              </FieldRow>

              {/* 能力声明：并发上限 + opencode 版本 */}
              <FieldRow
                label="工作空间"
                hint="worker 只能服务所属空间；空间由下方注册令牌决定"
              >
                <select
                  data-testid="install-workspace-select"
                  value={workspaceId}
                  onChange={(e) => setWorkspaceId(e.target.value)}
                  style={inputStyle}
                >
                  <option value="">（使用服务端默认空间）</option>
                  {workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                      {w.isSystem ? "（平台共享空间）" : ""}
                    </option>
                  ))}
                </select>
              </FieldRow>

              <FieldRow
                label="空间注册令牌"
                hint="一个令牌即代表一个空间；注册与运行期鉴权都用它"
              >
                <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                  <input
                    data-testid="install-space-token-input"
                    value={joinTokenBusy ? "签发中…" : joinToken}
                    readOnly
                    spellCheck={false}
                    style={{ ...inputStyle, flex: 1, fontFamily: fontFamily.mono }}
                  />
                  <button
                    type="button"
                    data-testid="install-regenerate-space-token"
                    disabled={joinTokenBusy || !workspaceId}
                    onClick={() => workspaceId && void issueJoinToken(workspaceId)}
                    style={{
                      flexShrink: 0,
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[700],
                      fontSize: fontSize.sm,
                      fontWeight: 600,
                      cursor: joinTokenBusy ? "wait" : "pointer",
                      fontFamily: fontFamily.body,
                      whiteSpace: "nowrap",
                    }}
                  >
                    ↻ 重新生成
                  </button>
                </div>
                {joinTokenError ? (
                  <span
                    data-testid="install-space-token-error"
                    role="alert"
                    style={{ fontSize: fontSize.xs, color: "#B91C1C" }}
                  >
                    {joinTokenError}
                  </span>
                ) : (
                  <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                    已自动签发并写入安装命令（X_WORKER_TOKEN / --token）；重新生成会立即作废旧令牌
                  </span>
                )}
              </FieldRow>

              <FieldRow label="并发上限" hint="写入 WORKER_MAX_INSTANCES · 控制面按此调度">
                <select
                  data-testid="concurrency-select"
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                  style={{ ...inputStyle, cursor: "pointer" }}
                >
                  {[2, 4, 6, 8, 12, 16].map((n) => (
                    <option key={n} value={n}>
                      {n} 并发
                    </option>
                  ))}
                </select>
              </FieldRow>

              {isDsh && (
                <div
                  data-testid="dsh-config"
                  style={{
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: neutral[50],
                    fontSize: fontSize.xs,
                    lineHeight: 1.6,
                    color: neutral[500],
                  }}
                >
                  dsh 的模型与凭据由「模型管理」下发，安装时无需填写；前提是该 provider 已配好 baseUrl 与请求头。
                </div>
              )}

              {/* 网络可达性（可选）：外部/跨机 worker 专用 */}
              <div style={{ display: "flex", flexDirection: "column", gap: space.md, paddingTop: space.sm, borderTop: `1px solid ${neutral[100]}` }}>
                <div style={{ display: "flex", alignItems: "baseline", gap: space.sm }}>
                  <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700] }}>网络可达性（可选）</span>
                  <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>外部/跨机 worker 必填 · 集群内留空</span>
                </div>

                <FieldRow
                  label="上报 IP（advertise-host）"
                  hint={
                    method === "docker" && !advertiseHost
                      ? "⚠️ docker 安装必填：容器内自动探测到的是容器 IP，控制面连不上"
                      : "只填 IP，如 192.168.1.100（跨机 / docker 安装必填）"
                  }
                >
                  <input
                    data-testid="advertise-host-input"
                    value={advertiseHost}
                    onChange={(e) => setAdvertiseHost(e.target.value)}
                    placeholder="192.168.1.100"
                    spellCheck={false}
                    style={
                      method === "docker" && !advertiseHost
                        ? { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                        : inputStyle
                    }
                  />
                  {method === "docker" && !advertiseHost && (
                    <span style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}>
                      容器内网卡是 eth0，自动探测上报的是容器 IP ⇒ 控制面拨不到，
                      表现为「注册成功但派发报 worker 不可用: fetch failed」。请填宿主机 IP。
                    </span>
                  )}
                  {method === "docker" && (
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                      同一台宿主机跑多个容器时 IP 可填同一个，靠「Worker 标识 + 执行端口」区分：
                      每个容器填不同标识与不同端口（如 4198、4199），控制面会分别拨
                      &lt;宿主机 IP&gt;:&lt;各自的执行端口&gt;。
                    </span>
                  )}
                </FieldRow>

                {method === "docker" && (
                  <FieldRow
                    label="执行端口（WORKER_EXEC_PORT）"
                    hint="同机多容器必须不同：默认 4198，第二个可填 4199"
                  >
                    <input
                      data-testid="docker-exec-port-input"
                      value={dockerExecPortInput}
                      onChange={(e) => setDockerExecPortInput(e.target.value)}
                      placeholder="4198"
                      inputMode="numeric"
                      spellCheck={false}
                      style={
                        dockerExecPortValid
                          ? inputStyle
                          : { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                      }
                    />
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                      会同时写入 -e WORKER_EXEC_PORT 与 -p 映射（容器内与控制面拨号端口一致）；
                      控制面只按上报的宿主机 IP + 该端口访问，不依赖容器内网 IP。
                    </span>
                    {!dockerExecPortValid && (
                      <span style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}>
                        端口需为 1–65535 的整数，当前按 4198 生成命令。
                      </span>
                    )}
                  </FieldRow>
                )}

                <FieldRow label="MCP 地址（mcp-url）" hint="缺省已填当前控制面内置 MCP 入口">
                  <input
                    data-testid="mcp-url-input"
                    value={mcpUrl}
                    onChange={(e) => setMcpUrl(e.target.value)}
                    placeholder="http://<控制面外部地址>/api/v1/platform-mcp"
                    spellCheck={false}
                    style={inputStyle}
                  />
                </FieldRow>
              </div>

              {method === "docker" && (
                <div
                  data-testid="docker-persistence-limits"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.md,
                    paddingTop: space.sm,
                    borderTop: `1px solid ${neutral[100]}`,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "baseline", gap: space.sm }}>
                    <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[700] }}>
                      持久化与资源限制（docker）
                    </span>
                    <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                      容器重建不丢数据 · 防止占满宿主机
                    </span>
                  </div>

                  <FieldRow
                    label="宿主机数据目录（可选）"
                    hint="留空 = 自动创建命名卷（推荐）"
                  >
                    <input
                      data-testid="docker-data-dir-input"
                      value={dockerDataDir}
                      onChange={(e) => setDockerDataDir(e.target.value)}
                      placeholder="例如 /data/vteam-worker（留空 = Docker 命名卷）"
                      spellCheck={false}
                      style={inputStyle}
                    />
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                      映射 <code>/data/vteam-worker</code>（工作目录）与 <code>/root</code>（opencode.db / 模型凭据 / 浏览器状态）
                      {isDsh ? "，dsh 另映射 /data/dsh-home" : ""}；
                      填写后会挂载宿主机目录下的 work、home{isDsh ? "、dsh-home" : ""}（Docker 会自动创建）；
                      同机多容器请为每个容器使用不同目录或留空（按 Worker 标识/执行端口自动区分命名卷）。
                    </span>
                  </FieldRow>

                  <FieldRow label="CPU 上限（--cpus）" hint="留空 = 不限制；默认 4 核">
                    <input
                      data-testid="docker-cpu-input"
                      value={dockerCpuLimit}
                      onChange={(e) => setDockerCpuLimit(e.target.value)}
                      placeholder="4"
                      inputMode="decimal"
                      spellCheck={false}
                      style={
                        dockerCpuValid
                          ? inputStyle
                          : { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                      }
                    />
                    {!dockerCpuValid && (
                      <span style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}>
                        CPU 上限需为正数（如 4、1.5），当前不写入 --cpus。
                      </span>
                    )}
                  </FieldRow>

                  <FieldRow label="内存上限（--memory）" hint="留空 = 不限制；默认 8g">
                    <input
                      data-testid="docker-memory-input"
                      value={dockerMemoryLimit}
                      onChange={(e) => setDockerMemoryLimit(e.target.value)}
                      placeholder="8g"
                      spellCheck={false}
                      style={
                        dockerMemoryValid
                          ? inputStyle
                          : { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                      }
                    />
                    <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                      使用 Docker 单位后缀（b / k / m / g，如 8g、512m）；worker + 浏览器子进程共用此上限。
                    </span>
                    {!dockerMemoryValid && (
                      <span style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}>
                        内存上限格式无效（示例 8g、512m），当前不写入 --memory。
                      </span>
                    )}
                  </FieldRow>

                  <FieldRow label="进程数上限（--pids-limit）" hint="留空 = 不限制；默认 512">
                    <input
                      data-testid="docker-pids-input"
                      value={dockerPidsLimit}
                      onChange={(e) => setDockerPidsLimit(e.target.value)}
                      placeholder="512"
                      inputMode="numeric"
                      spellCheck={false}
                      style={
                        dockerPidsValid
                          ? inputStyle
                          : { ...inputStyle, borderColor: "rgba(217,119,6,0.55)" }
                      }
                    />
                    {!dockerPidsValid && (
                      <span style={{ fontSize: fontSize.xs, color: "var(--color-warn-text)", lineHeight: 1.6 }}>
                        进程数上限需为正整数，当前不写入 --pids-limit。
                      </span>
                    )}
                  </FieldRow>
                </div>
              )}
            </section>

            {/* ② 安装方式选择 */}
            <section data-testid="install-method-section" style={{ display: "flex", flexDirection: "column", gap: space.md }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <StepBadge index={2} />
                <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>
                  选择安装方式
                </span>
              </div>

              {/* Tab 切换 */}
              <div
                data-testid="install-method-tabs"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                  gap: space.sm,
                  padding: space.xs,
                  borderRadius: radius.lg,
                  backgroundColor: neutral[100],
                }}
              >
                {methods.map((m) => {
                  const active = method === m.key;
                  return (
                    <button
                      key={m.key}
                      type="button"
                      data-testid="install-method-tab"
                      data-method={m.key}
                      data-active={active ? "true" : "false"}
                      onClick={() => {
                        setMethod(m.key);
                        // Windows 首版只支持 opencode：切到该 Tab 时把引擎收回缺省，
                        // 避免「选了 dsh + Windows 命令」这种装完必定启动失败的组合。
                        if (m.key === "powershell") {
                          setEngine("opencode");
                        }
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.sm,
                        padding: `${space.md}px ${space.lg}px`,
                        borderRadius: radius.md,
                        border: "none",
                        backgroundColor: active ? "var(--color-surface)" : "transparent",
                        boxShadow: active ? shadow.sm : "none",
                        cursor: "pointer",
                        textAlign: "left",
                        fontFamily: fontFamily.body,
                      }}
                    >
                      <span
                        aria-hidden
                        style={{
                          width: 30,
                          height: 30,
                          flexShrink: 0,
                          borderRadius: radius.md,
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: active ? "color-mix(in srgb, var(--color-primary) 10%, transparent)" : neutral[100],
                          color: active ? "var(--color-accent-text)" : neutral[500],
                          fontSize: fontSize.lg,
                        }}
                      >
                        {m.icon}
                      </span>
                      <span style={{ minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: fontSize.md, fontWeight: 600, color: active ? neutral[900] : neutral[600] }}>
                          {m.label}
                        </span>
                        <span style={{ display: "block", fontSize: fontSize.xs, color: neutral[500], marginTop: 1 }}>
                          {m.desc}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* ③ 安装命令 */}
            <section data-testid="install-command-section" style={{ display: "flex", flexDirection: "column", gap: space.md }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <StepBadge index={3} />
                <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>
                  {method === "curl"
                    ? "curl 命令安装"
                    : method === "docker"
                      ? "docker 容器安装"
                      : "Windows PowerShell 安装（预览）"}
                </span>
                <span style={{ fontSize: fontSize.xs, color: neutral[500], marginLeft: "auto" }}>
                  在目标机器执行
                </span>
              </div>

              {/* docker 路径专用：镜像引用可编辑（内网机器拉不到 Docker Hub 时改填内网仓库） */}
              {method === "docker" && (
                <FieldRow
                  label="worker 镜像"
                  hint={
                    isDsh
                      ? "dsh 引擎镜像（Dockerfile.dsh 构建：node 24 + dsh CLI + bubblewrap）· 内网可换内网仓库"
                      : "Docker Hub 缺省 guojongg/vteam-worker · 内网可换内网仓库 · 须为含 opencode v2 适配的构建（≥ v1.1.0）"
                  }
                >
                  <input
                    data-testid="worker-image-input"
                    value={isDsh ? workerDshImage : workerImage}
                    onChange={(e) => (isDsh ? setWorkerDshImage(e.target.value) : setWorkerImage(e.target.value))}
                    placeholder={isDsh ? "guojongg/vteam-worker-dsh:latest" : "guojongg/vteam-worker:latest"}
                    spellCheck={false}
                    style={inputStyle}
                  />
                  <span style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
                    填完整镜像引用（仓库 + tag）。
                    {isDsh
                      ? "dsh 引擎缺省 guojongg/vteam-worker-dsh:latest（node 24 + dsh CLI + bubblewrap，已内置沙箱补丁）；内网机器改填内网仓库的 vteam-worker-dsh。"
                      : "opencode 引擎缺省 guojongg/vteam-worker:latest——发布流水线 IMAGE_NAMESPACE=guojongg 推送的命名空间；内网机器改填内网仓库 docker-hosted.ketaops.cc/ketaops/vteam-worker、docker-release.ketaops.cc/ketaops/vteam-worker（chart 缺省 docker.ketaops.cc/ketaops/vteam-worker），取目标机能拉通的那一个。镜像必须是包含 opencode v2 适配的构建。"}
                  </span>
                </FieldRow>
              )}

              {method === "powershell" && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    padding: `${space.sm}px ${space.md}px`,
                    borderRadius: radius.md,
                    backgroundColor: "rgba(180,83,9,0.06)",
                    border: "1px solid rgba(180,83,9,0.35)",
                    fontSize: fontSize.xs,
                    color: "var(--color-warn-text)",
                    lineHeight: 1.7,
                  }}
                >
                  <span>
                    ⚠️ Windows 安装器为预览版：已在 Windows 11 真机跑通「安装 → 注册 → 派发 → MCP 回复」
                    全链路（2026-11-14）；首版仅 opencode 引擎，自更新默认关闭（升级=重跑本命令）。
                  </span>
                  {isLoopbackOrigin && (
                    <span style={{ fontWeight: 600 }}>
                      ⚠️ 当前页面用回环地址（127.0.0.1/localhost）打开：生成的命令只适用于「控制面本机」。
                      给远程 Windows 安装请把命令里的 127.0.0.1 换成控制面局域网 IP（或从局域网地址打开本页）。
                    </span>
                  )}
                  <span>
                    需管理员 PowerShell；安装目录缺省 C:\ProgramData\vteam-worker（可用 -Dir 改）。
                    卸载：<code>{"C:\\ProgramData\\vteam-worker\\app\\scripts\\windows\\uninstall-worker.ps1 -InstallDir C:\\ProgramData\\vteam-worker"}</code>
                  </span>
                </div>
              )}

              <CommandBlock command={command} />

              {/* 安装步骤说明 */}
              <InstallSteps steps={steps} />
            </section>
          </div>

          {/* 底部操作：完成 / 取消 + 安装指引提示 */}
          <div
            data-testid="install-footer"
            style={{ display: "flex", alignItems: "center", gap: space.md }}
          >
            <button
              type="button"
              data-testid="install-confirm-button"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: space.xs,
                padding: `${space.sm + 2}px ${space.xl}px`,
                borderRadius: radius.pill,
                border: "none",
                backgroundColor: "var(--color-brand-fill)",
                color: "#FFFFFF",
                fontSize: fontSize.md,
                fontWeight: 500,
                cursor: "pointer",
                boxShadow: "0 6px 16px color-mix(in srgb, var(--color-primary) 30%, transparent)",
                fontFamily: fontFamily.body,
              }}
            >
              完成安装
            </button>
            <button
              type="button"
              data-testid="install-cancel-button"
              onClick={() => router.push("/workers")}
              style={{
                padding: `${space.sm + 2}px ${space.xl}px`,
                borderRadius: radius.pill,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[600],
                fontSize: fontSize.md,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              取消
            </button>
            <span
              style={{
                marginLeft: "auto",
                display: "flex",
                alignItems: "center",
                gap: space.xs,
                fontSize: fontSize.xs,
                color: neutral[500],
              }}
            >
              <span aria-hidden style={{ fontSize: fontSize.sm }}>▣</span>
              注册即入池 · 无需重启控制面（11.4 水平扩容）
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
