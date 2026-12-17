"use client";

/**
 * 系统管理 · 审计日志
 * =============================================================================
 * - 数据源：GET /api/v1/audit-logs（AdminGuard）；支持分类 Tab / 级别 / 操作者类型 /
 *   关键字筛选 + 分页，15s 自动刷新并结合手动刷新。
 * - 记录来源：worker 模型错误审计（worker_error）、server 看门狗审计
 *   （session_watchdog），以及后续所有用户操作（user_operation）统一落 audit_logs。
 * - 点击行打开右侧详情抽屉，展示 action/actor/target/summary 与 metadata JSON。
 * - 铁律（T15）：无 fixed / 100vh / 100vw；宿主 flex 容器 + absolute 抽屉。
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { isApiError } from "@/lib/errors";
import { EmptyState, Pagination, SegmentedTabs } from "@/src/components/ui";
import {
  auditLogsApi,
  type AuditLogItem,
  type AuditLogsListParams,
  type AuditLogsResponse,
} from "@/src/api/audit-logs";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
  surface,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

const CATEGORY_LABELS: Record<string, string> = {
  worker_error: "模型错误",
  session_watchdog: "会话看门狗",
  user_operation: "用户操作",
  security: "安全事件",
  system: "系统事件",
};

const SEVERITY_META: Record<string, { label: string; color: string; bg: string }> = {
  info: {
    label: "信息",
    color: "#2563EB",
    bg: "rgba(37,99,235,0.10)",
  },
  warning: {
    label: "警告",
    color: "#B45309",
    bg: "rgba(180,83,9,0.10)",
  },
  error: {
    label: "错误",
    color: "#DC2626",
    bg: "rgba(220,38,38,0.10)",
  },
  critical: {
    label: "严重",
    color: "#7F1D1D",
    bg: "rgba(127,29,29,0.12)",
  },
};

const ACTOR_LABELS: Record<string, string> = {
  user: "用户",
  agent: "Agent",
  worker: "Worker",
  system: "系统",
};

const CATEGORY_TABS = [
  { key: "", label: "全部" },
  { key: "worker_error", label: "模型错误" },
  { key: "session_watchdog", label: "会话看门狗" },
  { key: "user_operation", label: "用户操作" },
  { key: "security", label: "安全事件" },
  { key: "system", label: "系统事件" },
];

const SEVERITY_OPTIONS = [
  { value: "", label: "全部级别" },
  { value: "info", label: "信息" },
  { value: "warning", label: "警告" },
  { value: "error", label: "错误" },
  { value: "critical", label: "严重" },
];

const ACTOR_OPTIONS = [
  { value: "", label: "全部来源" },
  { value: "user", label: "用户" },
  { value: "agent", label: "Agent" },
  { value: "worker", label: "Worker" },
  { value: "system", label: "系统" },
];

function formatTime(iso?: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function metadataText(metadata: unknown): string {
  if (metadata === null || metadata === undefined) return "";
  if (typeof metadata === "string") return metadata;
  try {
    return JSON.stringify(metadata, null, 2);
  } catch {
    return String(metadata);
  }
}

function Chip({ label, color, bg }: { label: string; color: string; bg: string }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: `2px ${space.sm}px`,
        borderRadius: radius.pill,
        fontSize: fontSize.xs,
        fontWeight: 600,
        color,
        backgroundColor: bg,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

const sectionLabelStyle: CSSProperties = {
  fontSize: fontSize.xs,
  fontWeight: 600,
  color: neutral[500],
  marginBottom: space.xs,
};

export default function AuditLogsPage() {
  const [category, setCategory] = useState("");
  const [severity, setSeverity] = useState("");
  const [actorType, setActorType] = useState("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    setPage(1);
    setSelectedId(null);
  }, [category, severity, actorType]);

  useEffect(() => {
    setSelectedId(null);
  }, [debouncedKeyword, page]);

  const params: AuditLogsListParams = useMemo(
    () => ({
      ...(category ? { category } : {}),
      ...(severity ? { severity } : {}),
      ...(actorType ? { actorType } : {}),
      ...(debouncedKeyword ? { query: debouncedKeyword } : {}),
      page,
      pageSize,
    }),
    [category, severity, actorType, debouncedKeyword, page],
  );

  const listQuery = useQuery<AuditLogsResponse>({
    queryKey: ["audit-logs", params],
    queryFn: () => auditLogsApi.list(params),
    refetchInterval: 15000,
  });

  const items = listQuery.data?.items ?? [];
  const total = listQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const selected: AuditLogItem | null =
    items.find((item) => item.id === selectedId) ?? null;

  useEffect(() => {
    if (!selectedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId]);

  const selectStyle: CSSProperties = {
    padding: `${space.sm}px ${space.md}px`,
    borderRadius: radius.md,
    border: `1px solid ${neutral[200]}`,
    backgroundColor: surface,
    color: neutral[700],
    fontSize: fontSize.sm,
    fontFamily: fontFamily.body,
    cursor: "pointer",
  };

  return (
    <div
      data-testid="audit-logs-page"
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        position: "relative",
        overflow: "hidden",
        ...baseFont,
      }}
    >
      <div
        data-testid="audit-logs-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: `${space.xl}px ${space.xxl}px`,
        }}
      >
        <div
          style={{
            maxWidth: 1240,
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: space.lg,
          }}
        >
          {/* 工具条 */}
          <div
            data-testid="audit-logs-toolbar"
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.md,
              flexWrap: "wrap",
            }}
          >
            <SegmentedTabs
              items={CATEGORY_TABS}
              active={category}
              onChange={setCategory}
              testId="audit-logs-category-tabs"
              optionTestId="audit-logs-category-tab"
            />
            <select
              data-testid="audit-logs-severity-filter"
              value={severity}
              onChange={(e) => setSeverity(e.target.value)}
              style={selectStyle}
            >
              {SEVERITY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <select
              data-testid="audit-logs-actor-filter"
              value={actorType}
              onChange={(e) => setActorType(e.target.value)}
              style={selectStyle}
            >
              {ACTOR_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                flex: 1,
                minWidth: 220,
                maxWidth: 340,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: surface,
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
              }}
            >
              <span aria-hidden style={{ color: neutral[400], lineHeight: 1 }}>
                ⌕
              </span>
              <input
                data-testid="audit-logs-search"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索动作 / 摘要 / 对象 / 操作者…"
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: "none",
                  outline: "none",
                  backgroundColor: "transparent",
                  fontSize: fontSize.sm,
                  color: neutral[800],
                  fontFamily: fontFamily.body,
                }}
              />
            </div>
            <button
              type="button"
              data-testid="audit-logs-refresh"
              onClick={() => listQuery.refetch()}
              disabled={listQuery.isFetching}
              style={{
                ...selectStyle,
                marginLeft: "auto",
                cursor: listQuery.isFetching ? "default" : "pointer",
                opacity: listQuery.isFetching ? 0.6 : 1,
              }}
            >
              {listQuery.isFetching ? "刷新中…" : "刷新"}
            </button>
          </div>

          {listQuery.isError ? (
            <div
              data-testid="audit-logs-error"
              role="alert"
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                fontSize: fontSize.sm,
                color: "#DC2626",
                backgroundColor: "rgba(220,38,38,0.08)",
                border: "1px solid rgba(220,38,38,0.22)",
              }}
            >
              <span aria-hidden style={{ fontWeight: 700 }}>
                !
              </span>
              {isApiError(listQuery.error)
                ? listQuery.error.message
                : "加载审计日志失败"}
              <button
                type="button"
                onClick={() => listQuery.refetch()}
                style={{
                  marginLeft: "auto",
                  border: "none",
                  background: "transparent",
                  color: "#DC2626",
                  cursor: "pointer",
                  fontSize: fontSize.sm,
                  fontFamily: fontFamily.body,
                }}
              >
                重试
              </button>
            </div>
          ) : listQuery.isLoading ? (
            <div
              data-testid="audit-logs-loading"
              style={{ fontSize: fontSize.sm, color: neutral[500] }}
            >
              加载中…
            </div>
          ) : items.length === 0 ? (
            <div data-testid="audit-logs-empty">
              <EmptyState
                title={debouncedKeyword ? "未找到匹配的审计日志" : "暂无审计日志"}
                description={
                  debouncedKeyword
                    ? "换个关键词或放宽筛选条件试试。"
                    : "模型错误、会话看门狗及后续的用户操作审计记录会展示在这里。"
                }
              />
            </div>
          ) : (
            <>
              <div
                data-testid="audit-logs-count"
                style={{ fontSize: fontSize.sm, color: neutral[500] }}
              >
                共 {total} 条审计记录
              </div>
              <div
                data-testid="audit-logs-list"
                style={{ display: "flex", flexDirection: "column", gap: space.sm }}
              >
                {items.map((item) => {
                  const sev = SEVERITY_META[item.severity];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`audit-log-row-${item.id}`}
                      onClick={() => setSelectedId(item.id)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: space.md,
                        width: "100%",
                        textAlign: "left",
                        padding: `${space.md}px ${space.lg}px`,
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        borderLeft: `3px solid ${sev?.color ?? neutral[300]}`,
                        backgroundColor: surface,
                        cursor: "pointer",
                        boxShadow: shadow.sm,
                        fontFamily: fontFamily.body,
                      }}
                    >
                      <div
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: "flex",
                          flexDirection: "column",
                          gap: space.xs,
                        }}
                      >
                        <span
                          style={{
                            fontSize: fontSize.md,
                            fontWeight: 600,
                            color: neutral[900],
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {item.summary}
                        </span>
                        <span
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: space.sm,
                            flexWrap: "wrap",
                            fontSize: fontSize.xs,
                            color: neutral[500],
                          }}
                        >
                          <code
                            style={{
                              fontSize: fontSize.xs,
                              color: neutral[600],
                              backgroundColor: neutral[50],
                              padding: "0 4px",
                              borderRadius: radius.sm,
                            }}
                          >
                            {item.action}
                          </code>
                          <span>
                            {ACTOR_LABELS[item.actorType] ?? item.actorType} ·{" "}
                            {item.actorId}
                          </span>
                          <span>{item.target}</span>
                          <span>{formatTime(item.createdAt)}</span>
                        </span>
                      </div>
                      <Chip
                        label={CATEGORY_LABELS[item.category] ?? item.category}
                        color={neutral[600]}
                        bg={neutral[100]}
                      />
                      <Chip
                        label={sev?.label ?? item.severity}
                        color={sev?.color ?? neutral[600]}
                        bg={sev?.bg ?? neutral[100]}
                      />
                    </button>
                  );
                })}
              </div>
              <div style={{ display: "flex", justifyContent: "center" }}>
                <Pagination
                  page={page}
                  totalPages={totalPages}
                  onPageChange={setPage}
                  dataTestId="audit-logs-pagination"
                />
              </div>
            </>
          )}
        </div>
      </div>

      {selectedId && selected && (
        <>
          <div
            data-testid="audit-log-drawer-overlay"
            onClick={() => setSelectedId(null)}
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: "rgba(15,23,42,0.32)",
              zIndex: 40,
            }}
          />
          <div
            data-testid="audit-log-drawer"
            role="dialog"
            aria-label="审计日志详情"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: "min(560px, 92%)",
              backgroundColor: "var(--color-surface, #fff)",
              borderLeft: `1px solid ${neutral[200]}`,
              boxShadow: shadow.lg,
              zIndex: 50,
              display: "flex",
              flexDirection: "column",
              ...baseFont,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.md,
                padding: `${space.md}px ${space.lg}px`,
                borderBottom: `1px solid ${neutral[100]}`,
              }}
            >
              <span
                style={{
                  flex: 1,
                  fontSize: fontSize.md,
                  fontWeight: 700,
                  color: neutral[900],
                }}
              >
                审计日志详情
              </span>
              <button
                type="button"
                data-testid="audit-log-drawer-close"
                onClick={() => setSelectedId(null)}
                aria-label="关闭"
                style={{
                  border: "none",
                  background: "transparent",
                  fontSize: fontSize.xl,
                  color: neutral[500],
                  cursor: "pointer",
                  lineHeight: 1,
                }}
              >
                ×
              </button>
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: space.lg,
                display: "flex",
                flexDirection: "column",
                gap: space.lg,
              }}
            >
              <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap" }}>
                <Chip
                  label={SEVERITY_META[selected.severity]?.label ?? selected.severity}
                  color={SEVERITY_META[selected.severity]?.color ?? neutral[600]}
                  bg={SEVERITY_META[selected.severity]?.bg ?? neutral[100]}
                />
                <Chip
                  label={CATEGORY_LABELS[selected.category] ?? selected.category}
                  color={neutral[600]}
                  bg={neutral[100]}
                />
                <Chip
                  label={ACTOR_LABELS[selected.actorType] ?? selected.actorType}
                  color={neutral[600]}
                  bg={neutral[100]}
                />
              </div>

              <div>
                <div style={sectionLabelStyle}>摘要</div>
                <div
                  style={{
                    fontSize: fontSize.sm,
                    color: neutral[800],
                    whiteSpace: "pre-wrap",
                    lineHeight: 1.65,
                  }}
                >
                  {selected.summary}
                </div>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "110px minmax(0, 1fr)",
                  rowGap: space.sm,
                  columnGap: space.md,
                  fontSize: fontSize.sm,
                }}
              >
                <span style={{ color: neutral[500] }}>动作</span>
                <code style={{ color: neutral[800], wordBreak: "break-all" }}>
                  {selected.action}
                </code>
                <span style={{ color: neutral[500] }}>操作者</span>
                <span style={{ color: neutral[800], wordBreak: "break-all" }}>
                  {ACTOR_LABELS[selected.actorType] ?? selected.actorType} ·{" "}
                  {selected.actorId}
                </span>
                <span style={{ color: neutral[500] }}>对象</span>
                <code style={{ color: neutral[800], wordBreak: "break-all" }}>
                  {selected.target}
                </code>
                <span style={{ color: neutral[500] }}>时间</span>
                <span style={{ color: neutral[800] }}>
                  {formatTime(selected.createdAt)}
                </span>
                <span style={{ color: neutral[500] }}>记录 ID</span>
                <code style={{ color: neutral[800], wordBreak: "break-all" }}>
                  {selected.id}
                </code>
              </div>

              {metadataText(selected.metadata) && (
                <div>
                  <div style={sectionLabelStyle}>上下文（metadata）</div>
                  <pre
                    style={{
                      margin: 0,
                      padding: space.md,
                      borderRadius: radius.md,
                      backgroundColor: neutral[50],
                      border: `1px solid ${neutral[100]}`,
                      fontSize: fontSize.xs,
                      color: neutral[700],
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    }}
                  >
                    {metadataText(selected.metadata)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
