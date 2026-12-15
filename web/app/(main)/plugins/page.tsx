"use client";

import { Icon } from "@/src/components/ui/icon";

/**
 * OpenCode 插件管理页。
 * GET /plugins 与写接口均要求平台管理员/当前空间管理员；导航与 AppShell
 * 使用同一 canManageCurrentSpace 口径，普通成员不进入只读页。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  checkPluginUpdates,
  deletePlugin,
  listPlugins,
  pluginQueryKeys,
  updatePlugin,
  updatePluginFromSource,
} from "@/src/api/plugins";
import {
  ConfirmDialog,
  EmptyState,
  PageWindow,
  Pagination,
  PrimaryButton,
  RowAction,
  RowActions,
} from "@/src/components/ui";
import { isApiError } from "@/lib/errors";
import { canManageCurrentSpace } from "@/lib/permissions";
import { useAuthStore } from "@/lib/stores/authStore";
import {
  fontFamily,
  fontSize,
  layout,
  neutral,
  radius,
  shadow,
  space,
} from "@/src/theme/tokens";
import type {
  Plugin,
  PluginListParams,
  PluginsResponse,
  PluginSourceType,
  PluginWorkerState,
  PluginWorkerStatus,
} from "@/src/types/plugins";
import { PluginFormDialog } from "./plugin-form-dialog";

const PAGE_SIZE = 20;
const POLL_INTERVAL = 3000;
const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const inputStyle: CSSProperties = {
  minHeight: 38,
  padding: `${space.sm}px ${space.md}px`,
  border: `1px solid ${neutral[200]}`,
  borderRadius: radius.md,
  backgroundColor: "var(--color-surface)",
  color: neutral[900],
  fontSize: fontSize.md,
  fontFamily: fontFamily.body,
};

type SourceFilter = "all" | PluginSourceType;
type EnabledFilter = "all" | "enabled" | "disabled";
type NoticeKind = "info" | "success" | "error";

interface PluginFilters {
  name: string;
  sourceType: SourceFilter;
  enabled: EnabledFilter;
}

const EMPTY_FILTERS: PluginFilters = {
  name: "",
  sourceType: "all",
  enabled: "all",
};

const sourceLabels: Record<PluginSourceType, string> = {
  file: "文件",
  npm: "npm",
  git: "Git",
};

const workerStatusTheme: Record<
  PluginWorkerStatus,
  { label: string; mark: string; color: string; bg: string; border: string }
> = {
  pending: {
    label: "待同步",
    mark: "◌",
    color: "var(--color-warn-text)",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.28)",
  },
  installing: {
    label: "安装中",
    mark: "◐",
    color: "var(--color-accent-text)",
    bg: "var(--color-accent-soft)",
    border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
  },
  active: {
    label: "已激活",
    mark: "●",
    color: "var(--color-success-text)",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.28)",
  },
  failed: {
    label: "失败",
    mark: "✕",
    color: "var(--color-danger-text)",
    bg: "var(--color-danger-soft)",
    border: "rgba(239,68,68,0.22)",
  },
  disabled: {
    label: "已停用",
    mark: "○",
    color: neutral[500],
    bg: neutral[100],
    border: neutral[200],
  },
  removing: {
    label: "卸载中",
    mark: "◐",
    color: "var(--color-warn-text)",
    bg: "rgba(245,158,11,0.10)",
    border: "rgba(245,158,11,0.28)",
  },
};

const rowCss = `
  .plugin-row { transition: border-color .15s ease, box-shadow .15s ease; }
  .plugin-row:hover { border-color: color-mix(in srgb, var(--color-primary) 28%, transparent); box-shadow: ${shadow.md}; }
  @keyframes plugin-status-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
`;

function errorMessage(error: unknown, fallback: string): string {
  return isApiError(error) ? error.message : fallback;
}

function formatFileSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function isTransient(status: PluginWorkerStatus): boolean {
  return status === "pending" || status === "installing" || status === "removing";
}

function hasTransientWorkers(data: PluginsResponse | undefined): boolean {
  return Boolean(data?.items.some((plugin) => plugin.workerStates.some((state) => isTransient(state.status))));
}

function SourceBadge({ sourceType }: { sourceType: PluginSourceType }) {
  return (
    <span
      data-testid="plugin-source-type"
      data-source-type={sourceType}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: `2px ${space.sm}px`,
        borderRadius: radius.pill,
        border: "1px solid color-mix(in srgb, var(--color-primary) 22%, transparent)",
        backgroundColor: "var(--color-accent-soft)",
        color: "var(--color-accent-text)",
        fontSize: fontSize.xs,
        fontWeight: 600,
        whiteSpace: "nowrap",
      }}
    >
      {sourceLabels[sourceType]}
    </span>
  );
}

function EnabledBadge({ enabled }: { enabled: boolean }) {
  return (
    <span
      data-testid="plugin-enabled"
      data-enabled={enabled ? "true" : "false"}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: space.xs,
        padding: `2px ${space.sm}px`,
        borderRadius: radius.pill,
        border: `1px solid ${enabled ? "rgba(16,185,129,0.28)" : neutral[200]}`,
        backgroundColor: enabled ? "rgba(16,185,129,0.10)" : neutral[100],
        color: enabled ? "var(--color-success-text)" : neutral[500],
        fontSize: fontSize.xs,
        fontWeight: 600,
        whiteSpace: "nowrap",
      }}
    >
      <span aria-hidden>{enabled ? "●" : "○"}</span>
      {enabled ? "已启用" : "已停用"}
    </span>
  );
}

function WorkerStatusBadge({ status }: { status: PluginWorkerStatus }) {
  const theme = workerStatusTheme[status];
  const spinning = status === "installing" || status === "removing";
  return (
    <span
      data-testid="plugin-worker-status"
      data-status={status}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: space.xs,
        padding: `2px ${space.sm}px`,
        borderRadius: radius.pill,
        border: `1px solid ${theme.border}`,
        backgroundColor: theme.bg,
        color: theme.color,
        fontSize: fontSize.xs,
        fontWeight: 600,
        whiteSpace: "nowrap",
      }}
    >
      <span
        aria-hidden
        style={{
          lineHeight: 1,
          animation: spinning ? "plugin-status-spin 1.4s linear infinite" : undefined,
        }}
      >
        {theme.mark}
      </span>
      {theme.label}
    </span>
  );
}

function WorkerStateCard({ state }: { state: PluginWorkerState }) {
  const workerLabel = state.workerName || state.workerId;
  return (
    <div
      data-testid="plugin-worker-state"
      data-worker-id={state.workerId}
      data-status={state.status}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.sm,
        minWidth: 0,
        padding: space.md,
        borderRadius: radius.md,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: neutral[50],
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <span
          title={state.workerId}
          style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800], overflow: "hidden", textOverflow: "ellipsis" }}
        >
          {workerLabel}
        </span>
        <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
          节点{state.workerStatus === "online" ? "在线" : state.workerStatus === "offline" ? "离线" : `：${state.workerStatus}`}
        </span>
        <span style={{ marginLeft: "auto" }}><WorkerStatusBadge status={state.status} /></span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap", fontSize: fontSize.xs, color: neutral[500] }}>
        <span>已安装版本：{state.installedVersion || state.latestVersion || "—"}</span>
        {state.latestVersion && <span>最新：{state.latestVersion}</span>}
        {state.updateAvailable && (
          <span style={{ color: "var(--color-warn-text)", fontWeight: 600 }}>可更新</span>
        )}
      </div>

      {state.error && (
        <div
          data-testid="plugin-worker-error"
          style={{
            padding: `${space.xs}px ${space.sm}px`,
            borderRadius: radius.sm,
            backgroundColor: "var(--color-danger-soft)",
            color: "var(--color-danger-text)",
            fontSize: fontSize.xs,
            lineHeight: 1.6,
            overflowWrap: "anywhere",
          }}
        >
          {state.error}
        </div>
      )}

      <div style={{ fontSize: fontSize.xs, color: neutral[500] }}>
        最后同步：{formatTime(state.lastSyncAt)}
      </div>
    </div>
  );
}

interface PluginRowProps {
  plugin: Plugin;
  canManage: boolean;
  togglePending: boolean;
  commandPending: boolean;
  onEdit: (plugin: Plugin) => void;
  onToggle: (plugin: Plugin) => void;
  onDelete: (plugin: Plugin) => void;
  onCheck: (plugin: Plugin) => void;
  onUpdate: (plugin: Plugin) => void;
}

function PluginRow({
  plugin,
  canManage,
  togglePending,
  commandPending,
  onEdit,
  onToggle,
  onDelete,
  onCheck,
  onUpdate,
}: PluginRowProps) {
  const sourceDetail = plugin.sourceType === "file"
    ? [plugin.fileName, formatFileSize(plugin.fileSize)].filter(Boolean).join(" · ") || "文件信息不可用"
    : plugin.sourceSpec || "—";
  const workerBusy = plugin.workerStates.some((state) => isTransient(state.status));
  const hasUpdate = plugin.workerStates.some((state) => state.updateAvailable);

  return (
    <article
      data-testid="plugin-item"
      data-plugin-id={plugin.id}
      data-source-type={plugin.sourceType}
      data-enabled={plugin.enabled ? "true" : "false"}
      className="plugin-row"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.md,
        padding: space.lg,
        borderRadius: radius.lg,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: "var(--color-surface)",
        boxShadow: shadow.sm,
        ...baseFont,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: space.md, flexWrap: "wrap" }}>
        <span
          aria-hidden
          style={{
            flexShrink: 0,
            width: 38,
            height: 38,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            backgroundColor: "var(--color-accent-soft)",
            color: "var(--color-accent-text)",
            fontSize: fontSize.xl,
          }}
        >
          <Icon name="plugins" size={20} />
        </span>

        <div style={{ flex: 1, minWidth: 220, display: "flex", flexDirection: "column", gap: space.xs }}>
          <div style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <span style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>{plugin.name}</span>
            <SourceBadge sourceType={plugin.sourceType} />
            <EnabledBadge enabled={plugin.enabled} />
          </div>
          <span style={{ fontSize: fontSize.md, color: neutral[500], lineHeight: 1.6 }}>
            {plugin.description || "暂无说明"}
          </span>
          <span
            data-testid="plugin-source-detail"
            title={plugin.sourceType === "file" ? plugin.fileChecksum ?? undefined : plugin.sourceSpec ?? undefined}
            style={{
              fontSize: fontSize.xs,
              color: neutral[500],
              fontFamily: fontFamily.mono,
              overflowWrap: "anywhere",
            }}
          >
            {sourceDetail}
          </span>
        </div>

        {canManage && (
          <RowActions style={{ flexWrap: "wrap", marginLeft: "auto" }}>
            {plugin.sourceType !== "file" && (
              <>
                <RowAction
                  testid="plugin-check-button"
                  onClick={() => onCheck(plugin)}
                  disabled={commandPending || workerBusy}
                  title={workerBusy ? "Worker 正在处理该插件，请等待状态稳定后检查" : "向 Worker 下发检查更新指令"}
                >
                  检查更新
                </RowAction>
                <RowAction
                  testid="plugin-update-button"
                  tone={hasUpdate ? "accent" : "default"}
                  onClick={() => onUpdate(plugin)}
                  disabled={commandPending || workerBusy}
                  title={workerBusy ? "Worker 正在处理该插件，请等待状态稳定后更新" : "从 npm/Git 来源更新插件"}
                >
                  更新
                </RowAction>
              </>
            )}
            <RowAction testid="plugin-edit-button" onClick={() => onEdit(plugin)}>编辑</RowAction>
            <RowAction
              testid="plugin-toggle-button"
              tone={plugin.enabled ? "danger" : "accent"}
              onClick={() => onToggle(plugin)}
              disabled={togglePending}
            >
              {togglePending ? "处理中…" : plugin.enabled ? "停用" : "启用"}
            </RowAction>
            <RowAction testid="plugin-delete-button" tone="danger" onClick={() => onDelete(plugin)}>删除</RowAction>
          </RowActions>
        )}
      </div>

      <div style={{ borderTop: `1px solid ${neutral[100]}`, paddingTop: space.md }}>
        <div style={{ display: "flex", alignItems: "center", gap: space.sm, marginBottom: space.sm }}>
          <span style={{ fontSize: fontSize.xs, fontWeight: 600, color: neutral[500] }}>Worker 状态</span>
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{plugin.workerStates.length} 个节点</span>
        </div>
        {plugin.workerStates.length > 0 ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: space.sm }}>
            {plugin.workerStates.map((state) => (
              <WorkerStateCard key={state.workerId} state={state} />
            ))}
          </div>
        ) : (
          <div data-testid="plugin-worker-empty" style={{ padding: space.md, borderRadius: radius.md, backgroundColor: neutral[50], color: neutral[500], fontSize: fontSize.sm, textAlign: "center" }}>
            暂无 Worker 状态，等待节点同步
          </div>
        )}
      </div>
    </article>
  );
}

export default function PluginsPage() {
  const user = useAuthStore((state) => state.user);
  const viewWorkspace = useAuthStore((state) => state.viewWorkspace);
  const queryClient = useQueryClient();
  const canAccess = canManageCurrentSpace(user);
  // 跨空间只读视图允许查看，但所有写操作按既有横幅语义隐藏。
  const canManage = canAccess && !viewWorkspace;

  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<PluginFilters>(EMPTY_FILTERS);
  const [draftFilters, setDraftFilters] = useState<PluginFilters>(EMPTY_FILTERS);
  const [formState, setFormState] = useState<{ plugin: Plugin | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Plugin | null>(null);
  const [togglePendingId, setTogglePendingId] = useState<string | null>(null);
  const [commandPending, setCommandPending] = useState<{ id: string; action: "check" | "update" } | null>(null);
  const [notice, setNotice] = useState<{ kind: NoticeKind; text: string } | null>(null);

  const closeForm = useCallback(() => setFormState(null), []);
  const showNotice = useCallback((kind: NoticeKind, text: string) => setNotice({ kind, text }), []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const listParams = useMemo<PluginListParams>(() => ({
    page,
    pageSize: PAGE_SIZE,
    name: filters.name || undefined,
    sourceType: filters.sourceType === "all" ? undefined : filters.sourceType,
    enabled: filters.enabled === "all" ? undefined : filters.enabled === "enabled",
  }), [filters, page]);

  const pluginsQuery = useQuery({
    queryKey: pluginQueryKeys.list(listParams),
    queryFn: () => listPlugins(listParams),
    enabled: canAccess,
    refetchInterval: (query) => hasTransientWorkers(query.state.data) ? POLL_INTERVAL : false,
    refetchIntervalInBackground: false,
  });

  const items = pluginsQuery.data?.items ?? [];
  const total = pluginsQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const transientCount = items.filter((plugin) => plugin.workerStates.some((state) => isTransient(state.status))).length;
  const filterActive = filters.name !== "" || filters.sourceType !== "all" || filters.enabled !== "all";

  const invalidatePlugins = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: pluginQueryKeys.all });
  }, [queryClient]);

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => updatePlugin(id, { enabled }),
    onMutate: ({ id }) => setTogglePendingId(id),
    onSettled: () => setTogglePendingId(null),
    onSuccess: (_plugin, variables) => {
      invalidatePlugins();
      showNotice("success", variables.enabled ? "插件已启用" : "插件已停用");
    },
    onError: (error) => showNotice("error", errorMessage(error, "启停失败，请稍后重试")),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deletePlugin(id),
    onSuccess: () => {
      setDeleteTarget(null);
      invalidatePlugins();
      if (page > 1 && items.length === 1) setPage((current) => Math.max(1, current - 1));
      showNotice("success", "插件已删除");
    },
    onError: (error) => {
      setDeleteTarget(null);
      showNotice("error", errorMessage(error, "删除失败，请稍后重试"));
    },
  });

  const commandMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "check" | "update" }) =>
      action === "check" ? checkPluginUpdates(id) : updatePluginFromSource(id),
    onMutate: (variables) => setCommandPending(variables),
    onSettled: () => setCommandPending(null),
    onSuccess: (result, variables) => {
      invalidatePlugins();
      const actionLabel = variables.action === "check" ? "检查更新" : "更新";
      showNotice(
        result.workers > 0 ? "success" : "info",
        result.workers > 0
          ? `已向 ${result.workers} 个 Worker 下发${actionLabel}指令`
          : `当前没有可接收指令的 Worker，${actionLabel}未下发`,
      );
    },
    onError: (error) => showNotice("error", errorMessage(error, "指令下发失败，请稍后重试")),
  });

  const applyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPage(1);
    setFilters({
      name: draftFilters.name.trim(),
      sourceType: draftFilters.sourceType,
      enabled: draftFilters.enabled,
    });
  };

  const resetFilters = () => {
    setDraftFilters(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
    setPage(1);
  };

  const listError = pluginsQuery.isError
    ? isApiError(pluginsQuery.error) && pluginsQuery.error.status === 403
      ? "当前账号无权访问插件管理，请刷新登录信息或联系平台管理员"
      : errorMessage(pluginsQuery.error, "加载插件列表失败")
    : null;

  return (
    <PageWindow
      testId="plugins-page"
      maxWidth={layout.wide}
      style={{ position: "relative", backgroundColor: neutral[50], ...baseFont }}
    >
      <style>{rowCss}</style>

      {canAccess && (
        <div data-testid="plugins-toolbar" style={{ display: "flex", alignItems: "center", gap: space.md, flexWrap: "wrap" }}>
          <span data-testid="plugins-count" style={{ fontSize: fontSize.xs, color: neutral[500], backgroundColor: "var(--color-surface)", border: `1px solid ${neutral[200]}`, borderRadius: radius.pill, padding: "2px 10px", fontFamily: fontFamily.mono }}>
            {total} 个插件
          </span>
          <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
            {viewWorkspace ? "跨空间只读视图 · 管理操作已隐藏" : "按当前工作空间隔离 · 仅支持插件同步的新 OpenCode Worker"}
          </span>
          {canManage && (
            <PrimaryButton testid="plugin-create-button" onClick={() => setFormState({ plugin: null })} style={{ marginLeft: "auto" }}>
              新建插件
            </PrimaryButton>
          )}
        </div>
      )}

      {notice && canAccess && (
        <div
          data-testid="plugins-notice"
          data-kind={notice.kind}
          role="status"
          style={{
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${notice.kind === "error" ? "rgba(239,68,68,0.22)" : notice.kind === "success" ? "rgba(16,185,129,0.28)" : "color-mix(in srgb, var(--color-primary) 22%, transparent)"}`,
            backgroundColor: notice.kind === "error" ? "var(--color-danger-soft)" : notice.kind === "success" ? "rgba(16,185,129,0.10)" : "var(--color-accent-soft)",
            color: notice.kind === "error" ? "var(--color-danger-text)" : notice.kind === "success" ? "#065F46" : "var(--color-accent-text)",
            fontSize: fontSize.sm,
            lineHeight: 1.6,
          }}
        >
          {notice.text}
        </div>
      )}

      {listError && pluginsQuery.data && (
        <div
          data-testid="plugins-refresh-error"
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.md,
            padding: `${space.sm}px ${space.md}px`,
            borderRadius: radius.md,
            border: "1px solid rgba(239,68,68,0.22)",
            backgroundColor: "var(--color-danger-soft)",
            color: "var(--color-danger-text)",
            fontSize: fontSize.sm,
          }}
        >
          <span style={{ flex: 1 }}>{listError}</span>
          <RowAction testid="plugins-refresh-retry" onClick={() => void pluginsQuery.refetch()}>重试</RowAction>
        </div>
      )}

      {!user ? (
        <EmptyState testid="plugins-permission-loading" title="正在检查访问权限" description="请稍候…" />
      ) : !canAccess ? (
        <EmptyState
          testid="plugins-access-denied"
          icon="⚠"
          title="无权访问插件管理"
          description="插件管理仅对平台管理员或当前工作空间管理员开放。"
        />
      ) : (
        <>
          <form data-testid="plugins-filters" onSubmit={applyFilters} style={{ display: "flex", alignItems: "flex-end", gap: space.sm, flexWrap: "wrap", padding: space.md, borderRadius: radius.lg, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: space.xs, fontSize: fontSize.xs, fontWeight: 600, color: neutral[500] }}>
              插件名称
              <input
                data-testid="plugin-filter-name"
                aria-label="按插件名称筛选"
                value={draftFilters.name}
                onChange={(event) => setDraftFilters((current) => ({ ...current, name: event.target.value }))}
                maxLength={80}
                placeholder="搜索名称"
                style={{ ...inputStyle, minWidth: 220 }}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: space.xs, fontSize: fontSize.xs, fontWeight: 600, color: neutral[500] }}>
              来源
              <select
                data-testid="plugin-filter-source"
                aria-label="按来源类型筛选"
                value={draftFilters.sourceType}
                onChange={(event) => setDraftFilters((current) => ({ ...current, sourceType: event.target.value as SourceFilter }))}
                style={{ ...inputStyle, minWidth: 120 }}
              >
                <option value="all">全部来源</option>
                <option value="file">文件</option>
                <option value="npm">npm</option>
                <option value="git">Git</option>
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: space.xs, fontSize: fontSize.xs, fontWeight: 600, color: neutral[500] }}>
              启停状态
              <select
                data-testid="plugin-filter-enabled"
                aria-label="按启停状态筛选"
                value={draftFilters.enabled}
                onChange={(event) => setDraftFilters((current) => ({ ...current, enabled: event.target.value as EnabledFilter }))}
                style={{ ...inputStyle, minWidth: 120 }}
              >
                <option value="all">全部状态</option>
                <option value="enabled">已启用</option>
                <option value="disabled">已停用</option>
              </select>
            </label>
            <PrimaryButton type="submit" variant="outline" testid="plugin-filter-submit">查询</PrimaryButton>
            <RowAction testid="plugin-filter-reset" onClick={resetFilters}>重置</RowAction>
            {transientCount > 0 && (
              <span data-testid="plugins-polling" style={{ marginLeft: "auto", fontSize: fontSize.xs, color: "var(--color-accent-text)" }}>
                {transientCount} 个插件正在同步 · 每 3 秒自动刷新
              </span>
            )}
          </form>

          {pluginsQuery.isPending ? (
            <EmptyState testid="plugins-loading" title="正在加载插件" description="请稍候…" />
          ) : pluginsQuery.isError && !pluginsQuery.data ? (
            <EmptyState
              testid="plugins-error"
              icon="⚠"
              title="加载插件失败"
              description={listError ?? "请稍后重试"}
              action={<PrimaryButton variant="outline" testid="plugins-retry" onClick={() => void pluginsQuery.refetch()}>重试</PrimaryButton>}
            />
          ) : items.length === 0 ? (
            <EmptyState
              testid="plugins-empty"
              icon={<Icon name="plugins" size={24} strokeWidth={1.5} />}
              title={filterActive ? "没有匹配的插件" : "还没有插件"}
              description={filterActive ? "请调整名称、来源或启停状态筛选条件" : "新建文件、npm 或 Git 来源的 OpenCode 插件"}
              action={filterActive
                ? <PrimaryButton variant="outline" testid="plugins-empty-reset" onClick={resetFilters}>清除筛选</PrimaryButton>
                : canManage
                  ? <PrimaryButton testid="plugins-empty-create" onClick={() => setFormState({ plugin: null })}>新建插件</PrimaryButton>
                  : undefined}
            />
          ) : (
            <div data-testid="plugins-list" style={{ display: "flex", flexDirection: "column", gap: space.md }}>
              {pluginsQuery.isFetching && transientCount > 0 && (
                <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>正在刷新 Worker 状态…</span>
              )}
              {items.map((plugin) => (
                <PluginRow
                  key={plugin.id}
                  plugin={plugin}
                  canManage={canManage}
                  togglePending={togglePendingId === plugin.id}
                  commandPending={commandPending?.id === plugin.id}
                  onEdit={(selected) => setFormState({ plugin: selected })}
                  onToggle={(selected) => toggleMutation.mutate({ id: selected.id, enabled: !selected.enabled })}
                  onDelete={setDeleteTarget}
                  onCheck={(selected) => commandMutation.mutate({ id: selected.id, action: "check" })}
                  onUpdate={(selected) => commandMutation.mutate({ id: selected.id, action: "update" })}
                />
              ))}
            </div>
          )}

          {!pluginsQuery.isPending && pluginsQuery.data && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: space.md, flexWrap: "wrap" }}>
              <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                第 {page} 页 · 共 {total} 个插件
              </span>
              <Pagination page={page} totalPages={totalPages} onPageChange={setPage} dataTestId="plugins-pagination" />
            </div>
          )}
        </>
      )}

      {formState && canManage && (
        <PluginFormDialog
          key={formState.plugin?.id ?? "create"}
          plugin={formState.plugin}
          onClose={closeForm}
          onSaved={(saved, mode) => {
            invalidatePlugins();
            showNotice("success", `插件「${saved.name}」${mode === "create" ? "创建" : "保存"}成功`);
          }}
        />
      )}

      <ConfirmDialog
        testid="plugin-delete"
        open={deleteTarget !== null && canManage}
        title="删除插件"
        description={deleteTarget ? `确认删除「${deleteTarget.name}」？相关文件会一并清理，Worker 将收到卸载指令。` : undefined}
        confirmLabel="确认删除"
        pendingLabel="删除中…"
        submitting={deleteMutation.isPending}
        onClose={() => { if (!deleteMutation.isPending) setDeleteTarget(null); }}
        onConfirm={() => { if (deleteTarget) deleteMutation.mutate(deleteTarget.id); }}
      />
    </PageWindow>
  );
}
