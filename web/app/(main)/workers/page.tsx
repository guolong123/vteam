"use client";

/**
 * Worker 节点列表页（Phase 4 T13：worker-list 原型保真迁移 + 接 GET /workers）
 * =====================================================
 * 保真迁移自 docs/agent-platform/prototypes/worker-list/index.tsx（07 篇 11.2 / 11.4）。
 * 导航由 AppShell（app/(main)/layout.tsx）提供（NavTopBar + NavDock + CmdKPanel），本页仅渲染内容区。
 *
 * - 数据源（T7 已完成）：GET /workers → WorkerItem[]（id/name/opencodeVersion/
 *   capabilities{maxInstances,skills[],tools[]}/load{instances}/status/lastHeartbeatAt/registeredAt）。
 * - 状态映射：后端 online/offline/degraded → 原型三态 在线/离线/维护中（workerStatusTheme 逐 token 迁移）。
 * - 负载条：后端无 CPU 上报 → 以 load.instances / maxInstances 实例占用率驱动进度条
 *   （对齐原型 cpuColor 档位：≥75 红 / ≥50 琥珀 / 低绿），这是 load 字段的真实语义。
 * - 版本徽章 isV2：opencodeVersion 以 v2/2. 开头 → 紫色 V2Runtime 标注（对齐原型 v2.0.0-beta.1）。
 * - 实时性：worker.heartbeat SSE 需 T9 事件回流（未实现，server 当前不 emit）→ 轮询 10s
 *   （与心跳周期同频，refetchInterval）+ 1s tick 重算相对心跳时间。
 * - 安装入口（单一）：「安装 Worker」Link → /workers/install（独立安装向导页）——后端无新增
 *   端点，注册由 worker 进程 outbound 完成（"注册即入池"架构）。
 * - 操作按钮（查看详情/重启/下线）：查看详情已接线 → /workers/:id（T10 详情页）；
 *   重启/下线（UX-01）：后端新增 POST /workers/:id/restart、POST /workers/:id/shutdown
 *   ——worker 独立进程/容器，命令经心跳下行（T4a），重启由 worker 侧 RestartCoordinator
 *   执行、下线为立即标 offline + worker 优雅退出。按钮按 workers.edit 权限可用，
 *   offline 节点禁用（命令无心跳可取），busy 态显示进行中 + 页级错误条反馈。
 * - data-testid 与原型一致：worker-list-root/worker-stats/worker-card/
 *   worker-status/worker-version/worker-capability/worker-load/worker-heartbeat/
 *   worker-actions/worker-detail-button/worker-restart-button/worker-offline-button/
 *   worker-pool-hint；安装入口为 install-worker-link。
 * - 状态主题/数据模型/状态徽章等共享定义见 ./shared.tsx（与详情页共用，防漂移）。
 */
import { useEffect, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { canManageSpaceResource } from "@/lib/permissions";
import { useAuthStore } from "@/lib/stores/authStore";
import {
  ConfirmDialog,
  EmptyState,
  MetricCard,
  PageWindow,
  SectionTitle,
  Skeleton,
  UpgradeCommandDialog,
} from "@/src/components/ui";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import {
  WORKER_STATUS_LABEL,
  WORKER_UPDATE_STATE_LABEL,
  workerStatusTheme,
  loadColor,
  pulseCss,
  formatRelativeTime,
  WorkerStatusBadge,
  deriveServerBase,
  deriveWebBase,
  isNonReleasedVersion,
  isLoopbackHost,
  type WorkerItem,
} from "./shared";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 轮询周期（ms）：与 worker 心跳周期（10s）同频，server 30s 判离线前可捕捉状态翻转。 */
const POLL_INTERVAL_MS = 10_000;

/* ------------------------------ 子组件 ------------------------------ */

/** Worker 卡片：对齐 07 篇 11.2 注册字段 + 11.4 生命周期操作（原型 :207-456） */
function WorkerCard({
  worker,
  now,
  canEdit,
  canDelete,
  busy,
  dispatched,
  onRestart,
  onShutdown,
  onDelete,
  onUpdate,
  onUpgradeManual,
}: {
  worker: WorkerItem;
  now: number;
  /** workers.edit 权限（对齐后端 PermissionGuard；false 时操作按钮禁用 + 提示） */
  canEdit: boolean;
  /** workers.delete 权限（仅 offline 行显示删除入口） */
  canDelete: boolean;
  /** 当前进行中的操作（同一卡片任一操作 busy 时全部按钮禁用防并发） */
  busy: {
    workerId: string;
    action: "restart" | "shutdown" | "delete" | "update";
  } | null;
  /** 本次会话内已下发过更新（本地提示态；updateAvailable 翻 false 后自然消失） */
  dispatched: boolean;
  onRestart: (id: string) => void;
  onShutdown: (id: string) => void;
  onDelete: (id: string) => void;
  /** force=true 强制更新（跳过空闲判定，可能中断会话）；缺省空闲更新。 */
  onUpdate: (id: string, force?: boolean) => void;
  /** 不能自更新的节点：打开「手动升级」对话框（复制命令）。 */
  onUpgradeManual: (worker: WorkerItem) => void;
}) {
  const router = useRouter();
  const label = WORKER_STATUS_LABEL[worker.status];
  const theme = workerStatusTheme[label];
  const isOnline = worker.status === "online";
  const isOffline = worker.status === "offline";

  /* 能力声明（11.2）：并发上限 + skill/tool 数量。
   list 接口返回**摘要** capabilities（maxInstances/skills/tools，服务端 SQL 侧 JSON 提取，
   不含 models 大数组——整列读取 261KB 会触发 MySQL filesort OOM）。
   capabilities 为 null 仅表示「本次列表未携带/节点从未上报」，与真实 0 不同：
   用 reported 区分，避免把「未上报」显示成「0 并发 · 0 skill · 0 tool」误导资源评估
   （历史缺陷：列表恒 0 而详情 5 并发 / 1 skill / 8 tool）。 */
  const caps = worker.capabilities;
  const capsReported = caps !== null && caps !== undefined;
  const maxInstances = caps?.maxInstances ?? 0;
  const skillCount = caps?.skills?.length ?? 0;
  const toolCount = caps?.tools?.length ?? 0;

  /* 负载（11.2）：实例占用率驱动进度条（后端无 CPU 上报，取 load 真实语义） */
  const instances = worker.load?.instances ?? 0;
  const loadPct =
    maxInstances > 0 ? Math.round((instances / maxInstances) * 100) : 0;

  /* v2 标识：版本号 v2.x / 2.x 开头（对齐原型 v2.0.0-beta.1 → V2Runtime） */
  const isV2 = /^v?2\./.test(worker.opencodeVersion);
  /* 引擎：dsh 节点没有 opencode 版本（上报 unknown）⇒ 徽章改显引擎名，别显示 "unknown" */
  const engine = worker.capabilities?.engine === "dsh" ? "dsh" : "opencode";
  const isDsh = engine === "dsh";

  /*
   * 展示用版本串。
   *
   * ⚠️ 不能直接用 `worker.opencodeVersion`：server 落库前会对该字段做 semver 归一化
   * （`normalizeOpencodeVersion`，调度器按精确串过滤 worker 需要它），**会把
   * `0.2.2-rc.5` 抹成 `0.2.2`** —— 而 rc 与正式版的行为差异恰是排障最需要的信息。
   * 精确版本在 `capabilities.engineCapabilities.engineVersion`（不参与归一化）。
   * 旧 worker 没上报该字段时回落顶层值（兼容）。
   */
  const engineVersionRaw =
    (
      worker.capabilities as
        { engineCapabilities?: { engineVersion?: string } } | undefined
    )?.engineCapabilities?.engineVersion ?? worker.opencodeVersion;
  const displayVersion =
    engineVersionRaw === "unknown" ? undefined : engineVersionRaw;

  /* UX-01 操作可用性：workers.edit 权限 + 非 offline（命令需心跳下发）+ 非 busy */
  const isBusy = busy?.workerId === worker.id;
  const restartBusy = isBusy && busy?.action === "restart";
  const shutdownBusy = isBusy && busy?.action === "shutdown";
  const deleteBusy = isBusy && busy?.action === "delete";
  const updateBusy = isBusy && busy?.action === "update";
  const opsDisabled = !canEdit || isOffline || isBusy;

  /* ── 升级入口的可见性与形态 ────────────────────────────────────────
     **只在确实需要升级时显示**（`updateAvailable`）。
     - canSelfUpdate === true ⇒ 一键「更新」按钮；
     - 否则（false / undefined=旧 worker）⇒「升级命令」按钮 + 复制弹窗。

     ⚠️ 不要把 `upgradeHint !== undefined` 也算作可见条件（曾这样做，是 bug）：
     `upgradeHint` 的语义是"**这个节点不能自更新**，若需要升级就这么升"，
     它在「版本已对齐」时**同样存在**（用来解释能力缺失）。把它当可见条件
     ⇒ 升级完成后按钮**永远挂着**（用户实测："这个升级的状态怎么才能掉"）。
     server 侧 `updateAvailable` 已排除占位版本（local-compose / manual-*），
     所以它才是"是否真的需要升级"的唯一准绳。 */
  const canSelfUpdate = worker.canSelfUpdate === true;
  const updateEntryVisible = worker.updateAvailable;
  /* 更新策略菜单：空闲更新 / 强制更新（强制跳过空闲判定，可能中断会话） */
  const [updateMenuOpen, setUpdateMenuOpen] = useState(false);
  const [forceConfirmOpen, setForceConfirmOpen] = useState(false);
  const updateEntryDisabled = canSelfUpdate
    ? opsDisabled || dispatched
    : !canEdit;
  const opsTitle = !canEdit
    ? "无 workers.edit 权限"
    : isOffline
      ? "节点已离线，命令无法经心跳下发"
      : isBusy
        ? "操作进行中…"
        : "重启节点：经心跳命令下发，无活跃会话立即重启 serve";

  const card: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    padding: `${space.xl}px`,
    borderRadius: radius.lg,
    backgroundColor: "var(--color-surface)",
    /* 原型笔误修正：`theme.status` 不存在恒取 theme.border；按意图离线卡片用灰边框淡化 */
    border: `1px solid ${worker.status === "offline" ? neutral[200] : theme.border}`,
    boxShadow: isOnline ? shadow.md : shadow.sm,
    opacity: isOnline ? 1 : 0.86,
    ...baseFont,
  };

  return (
    <>
    <section
      data-testid="worker-card"
      data-worker-id={worker.id}
      data-status={label}
      style={card}
    >
      {/* 头部：workerId（mono）+ 状态徽章；name 为主机名/注册名，id 为路由主键 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            minWidth: 0,
          }}
        >
          <span
            aria-hidden
            style={{
              width: 10,
              height: 10,
              borderRadius: "50%",
              flexShrink: 0,
              backgroundColor: theme.color,
              color: theme.color,
              animation: isOnline
                ? "workerpulse-blink 2s ease-in-out infinite"
                : undefined,
            }}
          />
          <span
            data-testid="worker-id"
            data-worker-id={worker.id}
            title={`节点：${worker.name ?? "未命名节点"}`}
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              fontFamily: fontFamily.mono,
              letterSpacing: "-0.02em",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {worker.name ?? "未命名节点"}
          </span>
        </div>
        <WorkerStatusBadge status={worker.status} />
      </div>

      {/* 版本 + 主机名（name 为主机名，id 为路由主键，hover 卡片头部查看对应关系） */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          flexWrap: "wrap",
        }}
      >
        <span
          data-testid="worker-version"
          data-v2={isV2 ? "true" : "false"}
          data-engine={engine}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            fontSize: fontSize.sm,
            fontWeight: 600,
            color: isDsh ? "#7C3AED" : isV2 ? "#7C3AED" : neutral[600],
            backgroundColor: isDsh
              ? "rgba(124,58,237,0.10)"
              : isV2
                ? "rgba(124,58,237,0.10)"
                : neutral[100],
            border: `1px solid ${isDsh ? "rgba(124,58,237,0.22)" : isV2 ? "rgba(124,58,237,0.22)" : neutral[200]}`,
            padding: "2px 8px",
            borderRadius: radius.pill,
            fontFamily: fontFamily.mono,
          }}
        >
          {isDsh ? (
            <>
              <span aria-hidden style={{ fontSize: fontSize.xs }}>
                ⬢
              </span>
              dsh
              {/* 版本：dsh 上报的是**引擎真实版本**（含 `-rc.N`，如 0.2.2-rc.5）。
                  探测失败时 opencodeVersion 为 'unknown' ⇒ 不显示（不谎报版本）。 */}
              {displayVersion !== undefined && (
                <span style={{ fontWeight: 400, opacity: 0.85 }}>
                  {displayVersion}
                </span>
              )}
              <span aria-hidden style={{ fontWeight: 400, opacity: 0.7 }}>
                · DeepSeek Harness
              </span>
            </>
          ) : (
            <>
              {isV2 && (
                <span aria-hidden style={{ fontSize: fontSize.xs }}>
                  ⬢
                </span>
              )}
              {worker.opencodeVersion}
              {isV2 && (
                <span aria-hidden style={{ fontWeight: 400, opacity: 0.7 }}>
                  · V2Runtime
                </span>
              )}
            </>
          )}
        </span>
        <span
          data-testid="worker-hostname"
          data-hostname={worker.name ?? ""}
          title={`主机名：${worker.name ?? "未上报"}（仅展示标识，非详情路由主键——路由请用节点 ID ${worker.id}）`}
          style={{
            fontSize: fontSize.sm,
            color: neutral[500],
            fontFamily: fontFamily.mono,
          }}
        >
          ⬢ 主机 {worker.name ?? "未命名节点"}
        </span>
        {worker.codeVersion && (
          <span
            data-testid="worker-code-version"
            title={`代码版本 ${worker.codeVersion}（期望：${worker.expectedVersion ?? "未配置"}）`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              fontSize: fontSize.xs,
              fontWeight: 600,
              color: worker.updateAvailable
                ? "var(--color-warning-text)"
                : neutral[500],
              backgroundColor: worker.updateAvailable
                ? "var(--color-warning-bg)"
                : neutral[100],
              border: `1px solid ${
                worker.updateAvailable
                  ? "var(--color-warning-border)"
                  : neutral[200]
              }`,
              padding: "1px 6px",
              borderRadius: radius.pill,
              fontFamily: fontFamily.mono,
            }}
          >
            代码{" "}
            {worker.codeVersion.length > 10
              ? worker.codeVersion.slice(0, 10)
              : worker.codeVersion}
          </span>
        )}
        {worker.updateAvailable && (
          <span
            data-testid="worker-update-available"
            style={{
              display: "inline-flex",
              alignItems: "center",
              fontSize: fontSize.xs,
              fontWeight: 600,
              color: "var(--color-warning-text)",
              backgroundColor: "var(--color-warning-bg)",
              border: "1px solid var(--color-warning-border)",
              padding: "1px 6px",
              borderRadius: radius.pill,
              fontFamily: fontFamily.body,
            }}
          >
            待更新
          </span>
        )}
      </div>

      {/* 自更新执行状态（worker 上报五态 + 粘滞回滚警示 + 已下发提示；无记录不占行） */}
      {(worker.updateState ||
        worker.rolledBack ||
        (dispatched && worker.updateAvailable)) && (
        <div
          data-testid="worker-update-state"
          style={{
            fontSize: fontSize.xs,
            color: neutral[500],
            display: "flex",
            gap: space.xs,
            alignItems: "center",
          }}
        >
          {worker.rolledBack || worker.updateState === "rolledback" ? (
            <span
              style={{ color: "var(--color-warning-text)", fontWeight: 600 }}
            >
              ⚠ 已回滚（新版本异常）
            </span>
          ) : (
            <span>
              {WORKER_UPDATE_STATE_LABEL[worker.updateState ?? ""] ??
                worker.updateState}
            </span>
          )}
          {dispatched && worker.updateAvailable && (
            <span>· 已下发，空闲后执行</span>
          )}
        </div>
      )}

      {/* 能力声明：并发上限 + skill/tool 数量（11.2 能力声明） */}
      <div
        data-testid="worker-capability"
        style={{ display: "flex", gap: space.md }}
      >
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            gap: 2,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: neutral[50],
            border: `1px solid ${neutral[100]}`,
          }}
        >
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            并发上限
          </span>
          <span
            data-testid="worker-capability-max-instances"
            data-reported={capsReported ? "true" : "false"}
            title={
              capsReported
                ? undefined
                : "该节点本次未携带能力声明（可能从未上报），非 0 并发"
            }
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: capsReported ? neutral[800] : neutral[500],
            }}
          >
            {capsReported ? maxInstances : "未上报"}
            {capsReported && (
              <span
                style={{
                  fontSize: fontSize.xs,
                  fontWeight: 400,
                  color: neutral[500],
                  marginLeft: 2,
                }}
              >
                并发
              </span>
            )}
          </span>
        </div>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            gap: 2,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: neutral[50],
            border: `1px solid ${neutral[100]}`,
          }}
        >
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            可用能力
          </span>
          <span
            data-testid="worker-capability-counts"
            data-reported={capsReported ? "true" : "false"}
            title={
              capsReported
                ? undefined
                : "该节点本次未携带能力声明（可能从未上报），非 0 skill / 0 tool"
            }
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: capsReported ? neutral[800] : neutral[500],
            }}
          >
            {capsReported ? (
              <>
                {skillCount}
                <span
                  style={{
                    fontSize: fontSize.xs,
                    fontWeight: 400,
                    color: neutral[500],
                    marginLeft: 2,
                  }}
                >
                  skill
                </span>
                <span
                  style={{
                    fontSize: fontSize.xs,
                    fontWeight: 400,
                    color: neutral[300],
                    margin: "0 4px",
                  }}
                >
                  ·
                </span>
                {toolCount}
                <span
                  style={{
                    fontSize: fontSize.xs,
                    fontWeight: 400,
                    color: neutral[500],
                    marginLeft: 2,
                  }}
                >
                  tool
                </span>
              </>
            ) : (
              "未上报"
            )}
          </span>
        </div>
      </div>

      {/* 负载：实例数 + 占用率进度条（11.2 负载上报） */}
      <div
        data-testid="worker-load"
        style={{ display: "flex", flexDirection: "column", gap: space.sm }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>
            负载 ·{" "}
            <span style={{ fontWeight: 600, color: neutral[800] }}>
              {instances}
            </span>{" "}
            个实例
          </span>
          <span
            data-testid="worker-load-percent"
            style={{
              fontSize: fontSize.sm,
              fontWeight: 600,
              color: capsReported ? loadColor(loadPct) : neutral[500],
            }}
            title={capsReported ? undefined : "并发上限未上报，无法计算占用率"}
          >
            占用 {capsReported ? `${loadPct}%` : "—"}
          </span>
        </div>
        <div
          aria-hidden
          style={{
            width: "100%",
            height: 6,
            borderRadius: radius.pill,
            backgroundColor: neutral[100],
            overflow: "hidden",
          }}
        >
          <div
            style={{
              width: `${loadPct}%`,
              height: "100%",
              borderRadius: radius.pill,
              backgroundColor: loadColor(loadPct),
              transition: "width .4s ease",
            }}
          />
        </div>
      </div>

      {/* 心跳时间（11.4 心跳检测）：在线脉冲指示 */}
      <div
        data-testid="worker-heartbeat"
        data-online={isOnline ? "true" : "false"}
        style={{
          display: "flex",
          alignItems: "center",
          gap: space.xs,
          fontSize: fontSize.sm,
          color: isOnline ? neutral[500] : neutral[500],
        }}
      >
        <span
          aria-hidden
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            backgroundColor: isOnline ? "#10B981" : "var(--color-neutral-300)",
            color: "#10B981",
            animation: isOnline
              ? "workerpulse-ring 1.8s ease-out infinite"
              : undefined,
          }}
        />
        上次心跳 {formatRelativeTime(worker.lastHeartbeatAt, now)}
        <span style={{ marginLeft: "auto", color: neutral[500] }}>
          ● {isOnline ? "活跃" : "失联"}
        </span>
      </div>

      {/* 操作：查看详情（→ /workers/:id）/ 重启 / 下线（UX-01 真实调用，workers.edit 权限） */}
      <div
        data-testid="worker-actions"
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          gap: space.sm,
          borderTop: `1px solid ${neutral[100]}`,
          paddingTop: space.md,
        }}
      >
        <button
          type="button"
          data-testid="worker-detail-button"
          data-worker-id={worker.id}
          onClick={() => router.push(`/workers/${worker.id}`)}
          style={{
            flex: 1,
            padding: `${space.sm - 1}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[700],
            fontSize: fontSize.md,
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          查看详情
        </button>
        {/* 有更新时的两个入口：
            - 能自更新 ⇒ 「更新」按钮（一键下发，后台下载+重启）；
            - 不能自更新（Windows 缺省关闭 / 旧 worker）⇒ 「升级命令」按钮，
              点开弹窗复制命令让用户自己执行。**不能不给入口** —— 否则用户面对的是
              "按钮点了没反应"或"根本没有按钮"（本仓库此前的形态）。 */}
        {updateEntryVisible && (
          <button
            type="button"
            data-testid={
              canSelfUpdate
                ? "worker-update-button"
                : "worker-upgrade-manual-button"
            }
            data-worker-id={worker.id}
            disabled={canSelfUpdate ? opsDisabled || dispatched : !canEdit}
            title={
              !canEdit
                ? "无 workers.edit 权限"
                : isOffline
                  ? "离线节点无法接收更新指令"
                  : !canSelfUpdate
                    ? "该节点不能自动升级，点开复制升级命令"
                    : dispatched
                      ? "指令已下发，等待 worker 空闲执行"
                      : "下载新版本并在空闲时重启生效"
            }
            onClick={() =>
              canSelfUpdate
                ? setUpdateMenuOpen((v) => !v)
                : onUpgradeManual(worker)
            }
            style={{
              flex: 1,
              padding: `${space.sm - 1}px ${space.md}px`,
              borderRadius: radius.md,
              border: `1px solid ${
                updateEntryDisabled
                  ? neutral[100]
                  : "var(--color-warning-border)"
              }`,
              backgroundColor: updateEntryDisabled
                ? neutral[100]
                : "var(--color-warning-bg)",
              color: updateEntryDisabled
                ? neutral[500]
                : "var(--color-warning-text)",
              fontSize: fontSize.md,
              cursor: updateEntryDisabled ? "not-allowed" : "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            {!canSelfUpdate
              ? "升级命令"
              : updateBusy
                ? "下发中…"
                : dispatched
                  ? "已下发"
                  : updateMenuOpen
                    ? "选择更新方式 ▴"
                    : "更新 ▾"}
          </button>
        )}
        {updateMenuOpen && canSelfUpdate && !updateEntryDisabled && (
          <div
            data-testid="worker-update-menu"
            style={{
              position: "absolute",
              bottom: "100%",
              left: 0,
              marginBottom: 4,
              zIndex: 30,
              display: "flex",
              flexDirection: "column",
              gap: 2,
              padding: 4,
              minWidth: 190,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              boxShadow: shadow.md,
            }}
          >
            <button
              type="button"
              data-testid="worker-update-idle"
              onClick={() => {
                setUpdateMenuOpen(false);
                onUpdate(worker.id, false);
              }}
              style={{
                textAlign: "left",
                padding: `${space.xs}px ${space.sm}px`,
                borderRadius: radius.sm,
                border: "none",
                background: "none",
                color: neutral[700],
                fontSize: fontSize.sm,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              空闲更新（等会话结束）
            </button>
            <button
              type="button"
              data-testid="worker-update-force"
              onClick={() => {
                setUpdateMenuOpen(false);
                setForceConfirmOpen(true);
              }}
              style={{
                textAlign: "left",
                padding: `${space.xs}px ${space.sm}px`,
                borderRadius: radius.sm,
                border: "none",
                background: "none",
                color: "var(--color-danger-text)",
                fontSize: fontSize.sm,
                cursor: "pointer",
                fontFamily: fontFamily.body,
              }}
            >
              强制更新（中断会话）
            </button>
          </div>
        )}
        <button
          type="button"
          data-testid="worker-restart-button"
          data-worker-id={worker.id}
          disabled={opsDisabled}
          title={opsTitle}
          onClick={() => onRestart(worker.id)}
          style={{
            flex: 1,
            padding: `${space.sm - 1}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${opsDisabled ? neutral[100] : neutral[200]}`,
            backgroundColor: opsDisabled
              ? neutral[100]
              : "var(--color-surface)",
            color: opsDisabled ? neutral[500] : neutral[700],
            fontSize: fontSize.md,
            cursor: opsDisabled ? "not-allowed" : "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          {restartBusy ? "重启中…" : "重启"}
        </button>
        <button
          type="button"
          data-testid="worker-offline-button"
          data-worker-id={worker.id}
          disabled={opsDisabled}
          title={opsTitle}
          onClick={() => onShutdown(worker.id)}
          style={{
            flex: 1,
            padding: `${space.sm - 1}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${opsDisabled ? "transparent" : "rgba(239,68,68,0.22)"}`,
            backgroundColor: opsDisabled
              ? neutral[100]
              : "rgba(239,68,68,0.10)",
            color: opsDisabled ? neutral[500] : "#DC2626",
            fontSize: fontSize.md,
            cursor: opsDisabled ? "not-allowed" : "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          {shutdownBusy ? "下线中…" : "下线"}
        </button>
        {/* 删除入口：仅 offline 显示（online 节点后端 409 拒绝，前端直接不暴露） */}
        {isOffline && (
          <button
            type="button"
            data-testid="worker-delete-button"
            data-worker-id={worker.id}
            disabled={!canDelete || isBusy}
            title={
              !canDelete
                ? "无 workers.delete 权限"
                : isBusy
                  ? "操作进行中…"
                  : "删除离线节点：清理其全部关联数据（不可恢复）"
            }
            onClick={() => onDelete(worker.id)}
            style={{
              flex: 1,
              padding: `${space.sm - 1}px ${space.md}px`,
              borderRadius: radius.md,
              border: "none",
              backgroundColor: !canDelete || isBusy ? neutral[100] : "#DC2626",
              color: !canDelete || isBusy ? neutral[500] : "#FFFFFF",
              fontSize: fontSize.md,
              cursor: !canDelete || isBusy ? "not-allowed" : "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            {deleteBusy ? "删除中…" : "删除"}
          </button>
        )}
      </div>
    </section>
    <ConfirmDialog
      open={forceConfirmOpen}
      testid="confirm-worker-force-update"
      title="强制更新 Worker"
      description={`将立即下载新版本并重启节点「${worker.name || worker.id}」，可能中断正在执行的会话。确定继续？`}
      confirmLabel="强制更新"
      pendingLabel="下发中…"
      submitting={isBusy}
      onClose={() => setForceConfirmOpen(false)}
      onConfirm={() => {
        setForceConfirmOpen(false);
        onUpdate(worker.id, true);
      }}
    />
    </>
  );
}

/* ------------------------------ 页面主组件（AppShell 内容区） ------------------------------ */

export default function WorkersPage() {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();

  /* 1s tick：驱动各卡片相对心跳时间重算（数据本身由轮询刷新） */
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const now = Date.now();

  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: ["workers"],
    queryFn: () => api.get<WorkerItem[]>("/workers"),
    enabled: !!token,
    /* 实时性：worker.heartbeat SSE 需 T9 事件回流（未实现）→ 轮询与心跳周期同频 */
    refetchInterval: POLL_INTERVAL_MS,
  });

  /* UX-01：重启/下线操作权限（对齐后端 PermissionGuard workers.edit） */
  const canEditWorker = canManageSpaceResource(user, "workers", "edit");
  /* 删除权限（对齐后端 PermissionGuard workers.delete；admin all:true 放行） */
  const canDeleteWorker = canManageSpaceResource(user, "workers", "delete");

  /* 操作中的 worker（防并发：同一卡片任一操作 busy 时全部按钮均禁用） */
  const [busyWorker, setBusyWorker] = useState<{
    workerId: string;
    action: "restart" | "shutdown" | "delete" | "update";
  } | null>(null);
  /* 删除二次确认目标（null = 弹窗关闭） */
  const [deleteTarget, setDeleteTarget] = useState<WorkerItem | null>(null);
  /* 重启 / 下线二次确认目标（防误触：重启会中断会话、下线会迁移任务组） */
  const [pendingOp, setPendingOp] = useState<{
    worker: WorkerItem;
    action: "restart" | "shutdown";
  } | null>(null);
  /* 操作错误提示（页级，3s 自动消失，对齐 skills 页 notice 模式） */
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), 3000);
    return () => clearTimeout(timer);
  }, [actionError]);

  /* 重启：POST /workers/:id/restart → 命令经心跳下发，worker 侧重启 serve */
  const restartMutation = useMutation({
    mutationFn: (id: string) =>
      api.post<{ workerId: string; queued: boolean }>(`/workers/${id}/restart`),
    onMutate: (id) => setBusyWorker({ workerId: id, action: "restart" }),
    onSuccess: () => {
      setBusyWorker(null);
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["workers"] });
    },
    onError: (err) => {
      setBusyWorker(null);
      setActionError(isApiError(err) ? err.message : "重启失败，请稍后重试");
    },
  });

  /* 下线：POST /workers/:id/shutdown → 立即标 offline + 心跳命令触发 worker 退出 */
  const shutdownMutation = useMutation({
    mutationFn: (id: string) =>
      api.post<{ workerId: string; queued: boolean }>(
        `/workers/${id}/shutdown`,
      ),
    onMutate: (id) => setBusyWorker({ workerId: id, action: "shutdown" }),
    onSuccess: () => {
      setBusyWorker(null);
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["workers"] });
    },
    onError: (err) => {
      setBusyWorker(null);
      setActionError(isApiError(err) ? err.message : "下线失败，请稍后重试");
    },
  });

  /* 删除：DELETE /workers/:id（仅 offline；后端 409 拒绝 online/degraded）
     → ConfirmDialog 确认后执行 → 刷新列表；失败走页级错误条 */
  /* 已下发更新的 worker（本地提示态；updateAvailable 翻 false 后渲染条件自然清除） */
  const [dispatchedIds, setDispatchedIds] = useState<string[]>([]);

  /* 手动升级指引对话框：不能自更新的节点（Windows 缺省关闭 / 旧 worker）点「升级」打开，
     里面给一条可复制命令。用 worker 而不是 boolean：对话框要展示该节点的具体信息。 */
  const [upgradeTarget, setUpgradeTarget] = useState<WorkerItem | null>(null);

  /* 控制面 server 基址（给升级命令填地址）。
     server 只下发带 `{{SERVER_URL}}` 占位符的**模板**——它不知道用户从哪个地址打开控制面。
     这里用**浏览器当前 origin** 推导（`deriveServerBase`：web 13001 → server 13000），
     SSR 首帧为空、挂载后填充。回环地址另有警示（远程 worker 上会指向它自己）。 */
  const [serverBase, setServerBase] = useState("");
  const [webBase, setWebBase] = useState("");
  const [loopbackOrigin, setLoopbackOrigin] = useState(false);
  useEffect(() => {
    setServerBase(deriveServerBase(window.location.origin));
    setWebBase(deriveWebBase(window.location.origin));
    setLoopbackOrigin(isLoopbackHost(window.location.hostname));
  }, []);

  /* 自更新：POST /workers/:id/update?force=1 → 命令经心跳下发
     （workers.edit；目标版本由 server env 决定；force 跳过空闲判定） */
  const updateMutation = useMutation({
    mutationFn: ({ id, force }: { id: string; force: boolean }) =>
      api.post<{ status: string; version: string | null }>(
        `/workers/${id}/update`,
        undefined,
        force ? { query: { force: 1 } } : undefined,
      ),
    onMutate: ({ id }) => setBusyWorker({ workerId: id, action: "update" }),
    onSuccess: (_data, { id }) => {
      setBusyWorker(null);
      setActionError(null);
      setDispatchedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      queryClient.invalidateQueries({ queryKey: ["workers"] });
    },
    onError: (err) => {
      setBusyWorker(null);
      setActionError(
        isApiError(err) ? err.message : "下发更新失败，请稍后重试",
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      api.delete<{ id: string; deleted: boolean }>(`/workers/${id}`),
    onMutate: (id) => setBusyWorker({ workerId: id, action: "delete" }),
    onSuccess: () => {
      setBusyWorker(null);
      setDeleteTarget(null);
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: ["workers"] });
    },
    onError: (err) => {
      setBusyWorker(null);
      setDeleteTarget(null);
      setActionError(isApiError(err) ? err.message : "删除失败，请稍后重试");
    },
  });

  const items = data ?? [];

  const onlineCount = items.filter((w) => w.status === "online").length;
  const offlineCount = items.filter((w) => w.status === "offline").length;
  const degradedCount = items.filter((w) => w.status === "degraded").length;

  /* 统计条（对齐原型 4 卡；在线卡带脉冲动画） */
  const stats = [
    {
      label: "在线节点",
      value: onlineCount,
      theme: workerStatusTheme["在线"],
      pulse: true,
    },
    {
      label: "离线节点",
      value: offlineCount,
      theme: workerStatusTheme["离线"],
      pulse: false,
    },
    {
      label: "维护中",
      value: degradedCount,
      theme: workerStatusTheme["维护中"],
      pulse: false,
    },
    {
      label: "节点总数",
      value: items.length,
      theme: {
        color: "var(--color-primary)",
        bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
        border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
      },
      pulse: false,
    },
  ];

  return (
    <PageWindow
      testId="worker-list-root"
      style={{
        position: "relative",
        backgroundColor: neutral[50],
        fontFamily: fontFamily.body,
      }}
    >
      <style>{pulseCss}</style>

      {/* 状态统计条（11.2：控制面可见在线节点列表） */}
      <div
        data-testid="worker-stats"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: space.md,
          marginBottom: space.xl,
        }}
      >
        {stats.map((s) => (
          <MetricCard
            key={s.label}
            testid="worker-stat-card"
            dataAttrs={{ "data-stat": s.label }}
            layout="inline"
            label={s.label}
            value={s.value}
            dotColor={s.theme.color}
            valueColor={s.theme.color}
          />
        ))}
      </div>

      {/* UX-01：重启/下线操作错误条（页级，role=alert + 关闭按钮，3s 自动消失） */}
      {actionError && (
        <div
          data-testid="worker-action-error"
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            marginBottom: space.lg,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            backgroundColor: "rgba(239,68,68,0.10)",
            border: `1px solid rgba(239,68,68,0.22)`,
            color: "#DC2626",
            fontSize: fontSize.sm,
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ flexShrink: 0 }}>
            ⚠
          </span>
          <span style={{ flex: 1, minWidth: 0 }}>{actionError}</span>
          <button
            type="button"
            data-testid="worker-action-error-dismiss"
            aria-label="关闭提示"
            onClick={() => setActionError(null)}
            style={{
              flexShrink: 0,
              border: "none",
              background: "transparent",
              color: neutral[500],
              fontSize: fontSize.sm,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* 操作行：唯一入口「安装 Worker」→ /workers/install（11.4 水平扩容：新 worker 注册即入池） */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: space.lg,
        }}
      >
        <SectionTitle
          subtitle={`${items.length} 个节点 · 在线 ${onlineCount} 个 · 新节点注册即自动入池`}
        >
          Worker 节点池
        </SectionTitle>
        <Link
          href="/workers/install"
          data-testid="install-worker-link"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            padding: `${space.sm + 2}px ${space.lg}px`,
            borderRadius: radius.pill,
            border: `1px solid ${neutral[300]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[700],
            fontSize: fontSize.md,
            fontWeight: 500,
            textDecoration: "none",
            boxShadow: shadow.sm,
            fontFamily: fontFamily.body,
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.lg, lineHeight: 1 }}>
            ⌥
          </span>
          安装 Worker
        </Link>
      </div>

      {/* Worker 卡片网格 / 空状态 */}
      {isPending ? (
        <div
          data-testid="workers-loading"
          aria-busy="true"
          aria-label="Worker 列表加载中"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
            gap: space.lg,
          }}
        >
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.sm,
                padding: space.lg,
                borderRadius: radius.lg,
                backgroundColor: "var(--color-surface)",
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <Skeleton width={36} height={36} radius={10} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                  <Skeleton width="48%" height={13} />
                  <Skeleton width="34%" height={10} />
                </div>
              </div>
              <Skeleton width="88%" height={11} />
              <Skeleton width="70%" height={11} />
              <div style={{ display: "flex", gap: space.sm, paddingTop: space.xs }}>
                <Skeleton width={80} height={30} radius={8} />
                <Skeleton width={80} height={30} radius={8} />
              </div>
            </div>
          ))}
        </div>
      ) : isError ? (
        <div
          data-testid="workers-error"
          role="alert"
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: space.md,
            padding: `${space.xxl}px`,
            textAlign: "center",
            borderRadius: radius.lg,
            backgroundColor: "var(--color-surface)",
            border: `1px solid ${neutral[200]}`,
          }}
        >
          <div style={{ fontSize: fontSize.md, color: "#DC2626" }}>
            {isApiError(error) ? error.message : "加载 Worker 列表失败"}
          </div>
          <button
            type="button"
            data-testid="workers-retry"
            onClick={() => refetch()}
            style={{
              padding: `${space.sm}px ${space.lg}px`,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[600],
              fontSize: fontSize.md,
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="暂无 Worker 节点"
          description="点击上方「安装 Worker」获取一键部署命令，节点注册即自动入池"
          icon={<span aria-hidden>⚙</span>}
          action={
            <Link
              href="/workers/install"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: `6px ${space.lg}px`,
                borderRadius: radius.md,
                backgroundColor: "var(--color-primary)",
                color: "#FFF",
                fontSize: fontSize.sm,
                fontWeight: 600,
                textDecoration: "none",
                fontFamily: fontFamily.body,
              }}
            >
              安装 Worker
            </Link>
          }
        />
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
            gap: space.lg,
          }}
        >
          {items.map((w) => (
            <WorkerCard
              key={w.id}
              worker={w}
              now={now}
              canEdit={canEditWorker}
              canDelete={canDeleteWorker}
              busy={busyWorker}
              dispatched={dispatchedIds.includes(w.id)}
              onRestart={(id) => {
                const target = items.find((x) => x.id === id);
                if (target) setPendingOp({ worker: target, action: "restart" });
              }}
              onShutdown={(id) => {
                const target = items.find((x) => x.id === id);
                if (target) setPendingOp({ worker: target, action: "shutdown" });
              }}
              onUpdate={(id, force) =>
                updateMutation.mutate({ id, force: force === true })
              }
              onUpgradeManual={(w) => setUpgradeTarget(w)}
              onDelete={(id) => {
                const target = items.find((x) => x.id === id);
                if (target) setDeleteTarget(target);
              }}
            />
          ))}
        </div>
      )}

      {/* 底部说明（11.4：心跳超时标记离线，其上任务组进入待重调度） */}
      <div
        data-testid="worker-pool-hint"
        style={{
          marginTop: space.xl,
          padding: `${space.md}px ${space.lg}px`,
          borderRadius: radius.md,
          backgroundColor: "var(--color-surface)",
          border: `1px dashed ${neutral[200]}`,
          fontSize: fontSize.sm,
          color: neutral[500],
          lineHeight: 1.7,
          ...baseFont,
        }}
      >
        <span style={{ fontWeight: 600, color: neutral[500] }}>
          生命周期提示
        </span>{" "}
        · 心跳超时（连续 30 秒 = 3
        个心跳周期未上报）自动标记离线，其上的任务组按亲和与负载策略
        迁移到存活节点；新增节点无需重启控制面，注册即入池（水平扩容）。
      </div>

      {/* 手动升级指引：不能自更新的节点（Windows 缺省关闭 / 旧 worker）在这里拿升级命令。
          与上面的「更新」按钮互斥：能自更新的节点不会走到这里（upgradeHint 为 undefined）。 */}
      <UpgradeCommandDialog
        open={upgradeTarget !== null}
        workerLabel={upgradeTarget?.name ?? upgradeTarget?.id ?? ""}
        summary={upgradeTarget?.upgradeHint?.summary ?? ""}
        command={upgradeTarget?.upgradeHint?.command ?? ""}
        serverBase={serverBase}
        webBase={webBase}
        loopback={loopbackOrigin}
        reason={upgradeTarget?.upgradeHint?.reason}
        onClose={() => setUpgradeTarget(null)}
      />

      {/* 重启 / 下线二次确认 */}
      <ConfirmDialog
        testid="worker-op-confirm"
        open={pendingOp !== null}
        title={pendingOp?.action === "restart" ? "重启 Worker" : "下线 Worker"}
        description={
          pendingOp
            ? pendingOp.action === "restart"
              ? `确定重启节点「${pendingOp.worker.name ?? pendingOp.worker.id}」？正在执行的会话可能被中断，重启命令将在下次心跳时下发。`
              : `确定将节点「${pendingOp.worker.name ?? pendingOp.worker.id}」下线？节点将立即标记离线，其上的任务组会按调度策略迁移到存活节点。`
            : undefined
        }
        confirmLabel={pendingOp?.action === "restart" ? "重启" : "下线"}
        pendingLabel={pendingOp?.action === "restart" ? "重启中…" : "下线中…"}
        danger={pendingOp?.action === "shutdown"}
        submitting={restartMutation.isPending || shutdownMutation.isPending}
        onClose={() => {
          if (!restartMutation.isPending && !shutdownMutation.isPending) {
            setPendingOp(null);
          }
        }}
        onConfirm={() => {
          const op = pendingOp;
          if (!op) return;
          setPendingOp(null);
          if (op.action === "restart") restartMutation.mutate(op.worker.id);
          else shutdownMutation.mutate(op.worker.id);
        }}
      />

      {/* 删除离线 worker 二次确认（复用 ConfirmDialog，对齐 agents 页删除确认模式） */}
      <ConfirmDialog
        testid="worker-delete"
        open={deleteTarget !== null}
        title="删除 Worker"
        description={
          deleteTarget
            ? `确定删除离线节点「${deleteTarget.name ?? deleteTarget.id}」？删除后不可恢复，其模型可用性、会话实例与 worker 绑定数据将一并清理。`
            : undefined
        }
        confirmLabel="确认删除"
        pendingLabel="删除中…"
        submitting={deleteMutation.isPending}
        onClose={() => {
          if (!deleteMutation.isPending) setDeleteTarget(null);
        }}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
        }}
      />
    </PageWindow>
  );
}
