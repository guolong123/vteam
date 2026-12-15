"use client";

/**
 * Worker 节点共享定义（workers 列表页 + 详情页共用）
 * =====================================================
 * 从 workers/page.tsx（T13 原型保真迁移）提取的页面级共享层：
 * - worker 三态（在线/离线/维护中）标签与主题、负载档位色、相对时间格式化、
 *   脉冲动画 CSS、状态徽章组件——两页语义必须一致，避免复制漂移。
 * - API 数据模型：WorkerItem（列表条目）+ WorkerDetail（详情，含 mcpStatus）。
 * - MCP 五态主题（connected/pending/disabled/failed/needs_auth）：对齐 skills 页
 *   mcpStatusTheme，语义独立于 worker 三态。
 * - 内置 git 工具清单（git_clone/git_pull/git_fetch/git_status/git_diff/git_log/
 *   git_push，17 篇 §4.1 七工具）：详情页区分「内置 git 工具 / 自定义工具」。
 * 这些均为 worker 域专属语义，遵循"扩展 token"范式不写 tokens.ts 基线。
 */
import type { CSSProperties, ReactNode } from "react";
import { neutral, space, radius, fontSize, fontFamily } from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/* ------------------------------ Worker 状态主题（原型 :40-44 逐 token，未入 tokens.ts） ------------------------------
 * 后端三态（online/offline/degraded）映射原型三态（在线/离线/维护中），色值同族于
 * statusColors：绿=在线 / 琥珀=维护中（degraded）/ 红=离线。语义独立于任务四态，
 * 遵循"扩展 token"范式在页面内定义具名常量并注释原因，不扩散共享层。
 */
export const WORKER_STATUS_LABEL = {
  online: "在线",
  offline: "离线",
  degraded: "维护中",
} as const;

export type WorkerStatusKey = keyof typeof WORKER_STATUS_LABEL;
export type WorkerStatusLabel = (typeof WORKER_STATUS_LABEL)[WorkerStatusKey];

export const workerStatusTheme: Record<
  WorkerStatusLabel,
  { color: string; bg: string; border: string }
> = {
  在线: { color: "var(--color-success-text)", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
  维护中: { color: "var(--color-warn-text)", bg: "rgba(245,158,11,0.10)", border: "rgba(245,158,11,0.28)" },
  离线: { color: "var(--color-danger-text)", bg: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.22)" },
};

/** 负载档位色（原型 :47-51）：高（红）/ 中（琥珀）/ 低（绿） */
export function loadColor(pct: number): string {
  if (pct >= 75) return "var(--color-danger-text)";
  if (pct >= 50) return "var(--color-warn-text)";
  return "#10B981";
}

/** 呼吸动画（scoped：workerpulse 前缀避免污染其他页面） */
export const pulseCss = `
@keyframes workerpulse-blink {
  0%, 100% { opacity: 1; box-shadow: 0 0 0 0 currentColor; }
  50% { opacity: .55; }
}
@keyframes workerpulse-ring {
  0% { box-shadow: 0 0 0 0 rgba(16,185,129,.45); }
  70% { box-shadow: 0 0 0 6px rgba(16,185,129,0); }
  100% { box-shadow: 0 0 0 0 rgba(16,185,129,0); }
}
`;

/* ------------------------------ API 数据模型（T7 toWorkerView：不含 tokenHash） ------------------------------ */

/** GET /workers 条目（对齐 schema Worker 对外视图；capabilities 为注册时上报的 Json）。
 *  列表接口不返回 capabilities（单行 300KB+，触发 MySQL filesort OOM）；详情接口仍返回。 */
export interface WorkerItem {
  id: string;
  /** 所属工作空间（ws_system = 平台共享节点） */
  workspaceId?: string;
  name: string | null;
  opencodeVersion: string;
  capabilities?: {
    maxInstances?: number;
    /**
     * 执行引擎（缺省 opencode —— 兼容 capabilities 里没有 engine 键的存量 worker）。
     * dsh = DeepSeek Harness 引擎：**没有 opencode serve**，控制面只连执行端点。
     */
    engine?: "opencode" | "dsh";
    /** 执行端点端口（控制面按 baseUrl 主机 + 该端口直连；opencode 侧另有 serve 的 port）。 */
    execPort?: number;
    /** T9：worker 侧注入的真实技能名清单（注册/reload-config 后刷新）。 */
    skills?: string[];
    /** T9：内置 git 7 工具 + 注入的自定义工具（去重）。 */
    tools?: string[];
    /** opencode serve 端口（T4c：随机端口重启后更新）。 */
    port?: number;
    /** opencode serve 对外基址（WORKER_ADVERTISE_HOST 语义）。 */
    baseUrl?: string;
    /**
     * C2：serve **探测到的全部模型** id 列表（providerID/modelID）。
     * ⚠️ 这是模型目录级的大列表（实测 7699 条），**不代表真正可用**——
     * 展示"可用模型"请用 executableModels。
     */
    models?: string[];
    /**
     * C7：**真正可执行**的模型 id 列表（providerID/modelID），由 worker 侧探测
     * （= worker 自己 spawn 的 serve 的 `GET /api/model`，带鉴权过滤），只含当前凭据实际能用、
     * 且已启用的模型。这是"可用模型"的权威来源，与 agent 配置的模型下拉口径一致。
     */
    executableModels?: string[];
  };
  load: { instances: number } | null;
  status: WorkerStatusKey;
  lastHeartbeatAt: string | null;
  registeredAt: string;
  /** C8：worker 默认模型 id（providerID/modelID；C2 register 上报或 PATCH 配置，null=未配置）。 */
  defaultModelId: string | null;
  /** worker-self-update：worker 代码版本（心跳上报；null=旧版本 worker 未上报）。 */
  codeVersion: string | null;
  /** worker-self-update：期望代码版本（server env CODE_VERSION 部署期常量；null=未配置 → 无更新语义）。 */
  expectedVersion: string | null;
  /** worker-self-update：最近一次自更新执行状态（worker 上报五态之一；null=无记录）。 */
  updateState: string | null;
  /** worker-self-update：自动回滚是否发生过（粘滞标志，供 UI 常显警示直到人工处理）。 */
  rolledBack: boolean;
  /** worker-self-update：是否有可用更新（server 计算：双版本存在且不等；'dev'/缺省 → false）。 */
  updateAvailable: boolean;
  /**
   * 该节点能否**自己完成升级**（worker 上报 `engineCapabilities.selfUpdate`）。
   * - `true`：显示「更新」按钮，一键下发；
   * - `false`：显示「升级命令」，点开复制让用户自己执行；
   * - `undefined`：旧 worker 未上报 ⇒ 按"不能自动升级"处理（不假设它能）。
   */
  canSelfUpdate?: boolean;
  /** 手动升级指引（server 计算；能自更新时为 undefined）。 */
  upgradeHint?: {
    /** 一句话说明（该在哪台机器上怎么执行）。 */
    summary: string;
    /** 可复制执行的命令；`kind=unknown` 时为空串（只给文字说明）。 */
    command: string;
    kind: "linux" | "windows" | "docker" | "unknown";
    /** 为什么不能一键升级（解释给用户看，避免以为按钮坏了）。 */
    reason?: string;
  };
}

/** 自更新执行状态 → 展示文案（五态契约见 plan worker-self-update Todo 4；未知值原样展示）。 */
export const WORKER_UPDATE_STATE_LABEL: Record<string, string> = {
  pending: "等待空闲执行",
  downloading: "下载更新中",
  restarting: "重启加载新版本",
  "ready-manual": "已下载，待手动重启",
  rolledback: "已回滚（新版本异常）",
};

/**
 * 心跳载荷中的单条 MCP 服务器状态（server McpStatusEntryDto）。
 *
 * ⚠️ **v2 是五态**：与 v2 的 `GET /api/mcp`（`Mcp.Server.status`）1:1 对齐、不折叠——
 * `pending`（还在连）与 `disabled`（配了但关着）**都不是 `failed`**。线契约两端同步扩展
 * （worker `McpServerStatus` ↔ server `MCP_STATUS` + `@IsIn`）；**退回三态会让下方主题表
 * 查表得 `undefined` ⇒ 详情页渲染报错**。
 */
export interface McpStatusEntry {
  serverName: string;
  status: "connected" | "pending" | "disabled" | "failed" | "needs_auth";
}

/** GET /workers/:id 详情（T9：合并该 worker 最近上报的 mcpStatus，每次心跳刷新）。 */
export interface WorkerDetail extends WorkerItem {
  mcpStatus: McpStatusEntry[];
}

/* ------------------------------ 相对时间（原型 heartbeat 字段"3 秒前"格式） ------------------------------ */

/** ISO 时间 → 相对时间文案；null（从未上报）返回占位。 */
export function formatRelativeTime(iso: string | null, now: number): string {
  if (!iso) return "从未上报";
  const diff = Math.max(0, now - new Date(iso).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/* ------------------------------ MCP 五态主题（对齐 skills 页 mcpStatusTheme） ------------------------------
 * worker 心跳探测上报的五态：connected=已连接（绿）/ pending=连接中（青，瞬态）/
 * disabled=已停用（灰，配了但关着）/ failed=连接失败（红）/ needs_auth=待授权（琥珀）。
 * 未上报 → 详情页空态提示（无 disconnected 过渡态，区别于 skills 页）。
 *
 * ⚠️ 本表是 `McpStatusEntry["status"]` 的 `Record` ⇒ **联合加一个态，这里必须同时加一个键**，
 * 否则该状态的徽章查表得 `undefined` ⇒ 详情页渲染报错。
 */
export const MCP_STATUS_THEME: Record<
  McpStatusEntry["status"],
  { label: string; mark: string; color: string; bg: string; border: string }
> = {
  connected: { label: "已连接", mark: "●", color: "var(--color-success-text)", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
  pending: { label: "连接中", mark: "◐", color: "var(--color-accent-text)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 22%, transparent)" },
  disabled: { label: "已停用", mark: "○", color: "var(--color-neutral-500)", bg: "var(--color-neutral-100)", border: "var(--color-neutral-200)" },
  failed: { label: "连接失败", mark: "✗", color: "var(--color-danger-text)", bg: "rgba(239,68,68,0.10)", border: "rgba(239,68,68,0.22)" },
  needs_auth: { label: "待授权", mark: "🔑", color: "var(--color-warn-text)", bg: "rgba(245,158,11,0.10)", border: "rgba(245,158,11,0.28)" },
};

/* ------------------------------ 内置 git 工具（17 篇 §4.1 七工具） ------------------------------ */

/** 内置 git 工具名（与 worker GIT_TOOLS 一致，工具名即权限 action）。 */
export const BUILTIN_GIT_TOOLS = new Set([
  "git_clone",
  "git_pull",
  "git_fetch",
  "git_status",
  "git_diff",
  "git_log",
  "git_push",
]);

/** capabilities.tools 中是否为内置 git 工具（否则为 T9 注入的自定义工具）。 */
export function isBuiltinGitTool(name: string): boolean {
  return BUILTIN_GIT_TOOLS.has(name);
}

/* ------------------------------ 状态徽章组件 ------------------------------ */

/** 状态徽章（worker 三态：在线 / 离线 / 维护中；在线带脉冲动画，原型 :167-204） */
export function WorkerStatusBadge({ status }: { status: WorkerStatusKey }) {
  const label = WORKER_STATUS_LABEL[status];
  const theme = workerStatusTheme[label];
  return (
    <span
      data-testid="worker-status"
      data-status={label}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: space.xs,
        padding: `${space.xs - 1}px ${space.sm + 2}px`,
        borderRadius: radius.pill,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        fontSize: fontSize.sm,
        fontWeight: 500,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        ...baseFont,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          backgroundColor: theme.color,
          flexShrink: 0,
          color: theme.color,
          animation:
            status === "online" ? "workerpulse-ring 1.6s ease-out infinite" : undefined,
        }}
      />
      {label}
    </span>
  );
}

/** 卡片通用样式基（详情页白卡：列表页 WorkerCard 同源）。 */
export function cardStyle(options?: { border?: string; shadow?: string }): CSSProperties {
  return {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    padding: `${space.xl}px`,
    borderRadius: radius.lg,
    backgroundColor: "var(--color-surface)",
    border: `1px solid ${options?.border ?? neutral[200]}`,
    boxShadow: options?.shadow ?? undefined,
    ...baseFont,
  };
}

/** 区块标题行（详情页各能力卡共用：图标 + 标题 + 右侧计数）。 */
export function SectionHeader({
  icon,
  title,
  count,
  right,
}: {
  icon: ReactNode;
  title: string;
  count?: number;
  right?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.sm,
        borderBottom: `1px solid ${neutral[100]}`,
        paddingBottom: space.sm,
      }}
    >
      <span aria-hidden style={{ fontSize: fontSize.lg, lineHeight: 1, color: neutral[500] }}>
        {icon}
      </span>
      <span style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>{title}</span>
      {count !== undefined && (
        <span
          style={{
            fontSize: fontSize.xs,
            fontWeight: 600,
            color: neutral[500],
            backgroundColor: neutral[100],
            border: `1px solid ${neutral[200]}`,
            padding: "1px 8px",
            borderRadius: radius.pill,
            fontFamily: fontFamily.mono,
          }}
        >
          {count}
        </span>
      )}
      {right}
    </div>
  );
}

/**
 * 该版本串是否是**占位/非发布值**（不参与版本比对）。
 *
 * 与 server 侧 `NON_RELEASED_CODE_VERSION_PATTERNS` **同义**（前端不能 import server 代码，
 * 故此处复写一份；两端口径由各自的单测钉住）。
 *
 * 为什么需要它：`local-compose`（compose 占位）/ `manual-<日期>`（Windows 安装戳）
 * 都不是"发布到哪个版本"的答案。不排除它们 ⇒ 升级成功后仍永久显示「待更新」
 *（`manual-20261121` ≠ `local-compose`，用户实测踩到）。
 */
export function isNonReleasedVersion(raw: string): boolean {
  const v = raw.trim();
  return (
    /^dev$/i.test(v) ||
    /^local-compose$/i.test(v) ||
    /^manual-/i.test(v) ||
    /^unknown$/i.test(v) ||
    /^container-unstamped$/i.test(v)
  );
}

/* ------------------------------ 升级命令地址推导 ------------------------------ */

/**
 * 判断 hostname 是否回环（127.0.0.1 / localhost / [::1]）。
 *
 * 为什么重要：升级命令要在 **worker 主机**上执行，而回环地址在那台机器上指向**它自己**
 * ⇒ 命令必然失败（连不到控制面）。安装页早有同款判定（`isLoopbackOrigin`），
 * 升级指引这里复用同一口径，避免两处对"什么是回环"认知分叉。
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/**
 * 由浏览器当前 origin 推导**控制面 server 基址**（升级命令里要填的地址）。
 *
 * 规则与安装页一致：web 端口 13001 → server 13000（compose 固定映射）；
 * 其它端口原样沿用（反代同域场景 server 与 web 同源）。
 *
 * ⚠️ 返回的是「**当前访问地址**」——用户用 `http://10.0.0.5:13001` 打开就得到
 * `http://10.0.0.5:13000`，不会是 127.0.0.1。只有在用户自己用回环地址打开时才是回环，
 * 此时调用方应提示"远程节点需换成局域网 IP"（无法自动得知控制面在局域网里的 IP）。
 */
/**
 * 静态资源基址（install-worker.ps1 / worker-src.tar.gz 所在处）。
 *
 * 为什么不复用 `deriveServerBase`：这些文件由 **web** 静态目录提供，
 * 而 compose 里 web 与 server 是**两个端口**（13001 / 13000）。
 * 早先两者混用 ⇒ 命令去 server 端口取脚本 ⇒ `Cannot GET /install-worker.ps1` 404。
 * 反代同域部署时 web 与 server 同源，此时二者相等（无需分别显示）。
 */
export function deriveWebBase(origin: string): string {
  try {
    return new URL(origin).toString().replace(/\/$/, "");
  } catch {
    return origin.replace(/\/$/, "");
  }
}

export function deriveServerBase(origin: string): string {
  try {
    const u = new URL(origin);
    if (u.port === "13001") u.port = "13000";
    return u.toString().replace(/\/$/, "");
  } catch {
    return origin.replace(/\/$/, "");
  }
}
