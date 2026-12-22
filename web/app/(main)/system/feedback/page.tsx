"use client";

/**
 * 平台反馈管理页（platform-feedback：Agent 吐槽反馈的审核面）
 * =============================================================================
 * - 数据源：GET /api/v1/feedback（status/category/severity/target/query/taskId/
 *   deleted/page/pageSize 过滤）；详情/审核/软删走 /feedback/:id（全部 AdminGuard，
 *   页面本身已挂在 /system 导航下，守卫在 server 侧）。
 * - 列表形态：行式列表（severity 色条 + 标题 + 芯片 + 时间）+ 右侧详情抽屉
 *   （absolute 浮层，铁律 T15：无 fixed 定位、无视口尺寸单位；宿主 = 页面根
 *   flex 容器 position:relative，滚动发生在内层 overflow:auto，与 memories 页同构）。
 * - 审核流转：抽屉内选目标状态（按 FEEDBACK_TRANSITIONS 枚举合法迁移）+ 审核备注；
 *   status=duplicate 必须填 duplicateOf（指向原始反馈 id）。非法流转 → 409 由
 *   server 拒绝，UI 内联报错。
 * - 软删：DELETE /feedback/:id（deletedAt=now，列表默认不可见，「已删除」视图可见）。
 * - 写入主通道是 Agent 侧 MCP 工具（vteam_feedback_report/feedback_list 白名单），
 *   本页不开放人工上报。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@/lib/errors";
import {
  ConfirmDialog,
  EmptyState,
  SegmentedTabs,
} from "@/src/components/ui";
import {
  feedbackApi,
  type FeedbackCategory,
  type FeedbackItem,
  type FeedbackSeverity,
  type FeedbackStatus,
  type FeedbacksListParams,
  type FeedbacksResponse,
} from "@/src/api/feedback";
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

/* ------------------------------ 枚举展示元数据 ------------------------------ */

const CATEGORY_LABELS: Record<FeedbackCategory, string> = {
  platform_mechanism: "平台机制",
  platform_tool: "平台工具",
  external_tool: "外部工具",
  model: "模型",
  other: "其他",
};

const SEVERITY_META: Record<
  FeedbackSeverity,
  { label: string; color: string; bg: string }
> = {
  blocker: { label: "阻塞", color: "#DC2626", bg: "rgba(220,38,38,0.10)" },
  major: { label: "严重", color: "#EA580C", bg: "rgba(234,88,12,0.10)" },
  minor: { label: "一般", color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)" },
  suggestion: { label: "建议", color: "#7C3AED", bg: "rgba(124,58,237,0.10)" },
};

const STATUS_META: Record<
  FeedbackStatus,
  { label: string; color: string; bg: string }
> = {
  new: { label: "新上报", color: "#2563EB", bg: "rgba(37,99,235,0.10)" },
  triaged: { label: "已查看", color: "var(--color-primary)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)" },
  accepted: { label: "已接受", color: "#7C3AED", bg: "rgba(124,58,237,0.10)" },
  rejected: { label: "不处理", color: "#6B7280", bg: "rgba(107,114,128,0.10)" },
  duplicate: { label: "重复", color: "#9333EA", bg: "rgba(147,51,234,0.10)" },
  fixed: { label: "已修复", color: "#16A34A", bg: "rgba(22,163,74,0.10)" },
};

/**
 * 状态机（前端镜像 server FEEDBACK_TRANSITIONS，仅用于渲染「可流转到」选项；
 * 合法性最终由 server 校验——非法流转 409 FEEDBACK_TRANSITION_INVALID）。
 */
const STATUS_TRANSITIONS: Record<FeedbackStatus, FeedbackStatus[]> = {
  new: ["triaged", "accepted", "rejected", "duplicate"],
  triaged: ["accepted", "rejected", "duplicate", "fixed"],
  accepted: ["fixed", "rejected"],
  rejected: ["new", "duplicate"],
  duplicate: ["new"],
  fixed: ["new"],
};

const STATUS_TABS: { key: string; label: string }[] = [
  { key: "", label: "全部" },
  { key: "new", label: "新上报" },
  { key: "triaged", label: "已查看" },
  { key: "accepted", label: "已接受" },
  { key: "fixed", label: "已修复" },
  { key: "rejected", label: "不处理" },
  { key: "duplicate", label: "重复" },
];

const CATEGORY_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部类别" },
  ...(Object.keys(CATEGORY_LABELS) as FeedbackCategory[]).map((key) => ({
    value: key,
    label: CATEGORY_LABELS[key],
  })),
];

const SEVERITY_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部严重度" },
  ...(Object.keys(SEVERITY_META) as FeedbackSeverity[]).map((key) => ({
    value: key,
    label: SEVERITY_META[key].label,
  })),
];

const ARCHIVE_TABS: { key: string; label: string }[] = [
  { key: "active", label: "活跃" },
  { key: "deleted", label: "已删除" },
];

const DRAWER_WIDTH = 520;

/* ------------------------------ 小组件 ------------------------------ */

function Chip({
  label,
  color,
  bg,
}: {
  label: string;
  color: string;
  bg: string;
}) {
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

function formatTime(iso?: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** evidence 展示：字符串原样，对象 JSON 缩进。 */
function evidenceText(evidence: unknown): string | null {
  if (evidence === null || evidence === undefined) return null;
  if (typeof evidence === "string") return evidence || null;
  try {
    return JSON.stringify(evidence, null, 2);
  } catch {
    return String(evidence);
  }
}

/* ------------------------------ 页面组件 ------------------------------ */

export default function FeedbackPage() {
  const queryClient = useQueryClient();

  /* ---------- 筛选状态 ---------- */
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [categoryFilter, setCategoryFilter] = useState<string>("");
  const [severityFilter, setSeverityFilter] = useState<string>("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [deleted, setDeleted] = useState(false);
  const [page, setPage] = useState(1);
  const pageSize = 20;
  /** 抽屉当前反馈 id（null = 关闭）。 */
  const [selectedId, setSelectedId] = useState<string | null>(null);

  /* ---------- 防抖 300ms ---------- */
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [keyword]);

  /* ---------- 切换筛选：重置页码并关闭抽屉 ---------- */
  useEffect(() => {
    setPage(1);
    setSelectedId(null);
  }, [statusFilter, categoryFilter, severityFilter, deleted]);

  /* ---------- 翻页/搜索变化：关闭抽屉 ---------- */
  useEffect(() => {
    setSelectedId(null);
  }, [debouncedKeyword, page]);

  /* ---------- 数据查询 ---------- */
  const listParams: FeedbacksListParams = useMemo(
    () => ({
      ...(statusFilter ? { status: statusFilter as FeedbackStatus } : {}),
      ...(categoryFilter
        ? { category: categoryFilter as FeedbackCategory }
        : {}),
      ...(severityFilter
        ? { severity: severityFilter as FeedbackSeverity }
        : {}),
      ...(debouncedKeyword ? { query: debouncedKeyword } : {}),
      ...(deleted ? { deleted: true } : {}),
      page,
      pageSize,
    }),
    [statusFilter, categoryFilter, severityFilter, debouncedKeyword, deleted, page],
  );
  const listQuery = useQuery<FeedbacksResponse>({
    queryKey: ["feedback", listParams],
    queryFn: () => feedbackApi.list(listParams),
  });

  const items = listQuery.data?.items ?? [];
  const total = listQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  /* ---------- 详情（抽屉打开时拉全行；列表行已含大部分字段） ---------- */
  const detailQuery = useQuery({
    queryKey: ["feedback", "detail", selectedId],
    queryFn: () => feedbackApi.get(selectedId as string),
    enabled: !!selectedId,
  });
  const selected: FeedbackItem | null =
    detailQuery.data ?? items.find((item) => item.id === selectedId) ?? null;

  /* ---------- 审核流转 ---------- */
  const invalidateFeedback = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["feedback"] });
  }, [queryClient]);

  const [reviewNote, setReviewNote] = useState("");
  const [reviewStatus, setReviewStatus] = useState<string>("");
  const [dupRef, setDupRef] = useState("");
  const [reviewError, setReviewError] = useState<string | null>(null);

  // 抽屉切换时重置审核表单
  useEffect(() => {
    setReviewNote(selected?.reviewNote ?? "");
    setReviewStatus("");
    setDupRef("");
    setReviewError(null);
  }, [selectedId, selected?.reviewNote]);

  const reviewMutation = useMutation({
    mutationFn: (input: {
      id: string;
      status?: FeedbackStatus;
      reviewNote?: string;
      duplicateOf?: string;
    }) =>
      feedbackApi.update(input.id, {
        ...(input.status ? { status: input.status } : {}),
        ...(input.reviewNote !== undefined ? { reviewNote: input.reviewNote } : {}),
        ...(input.duplicateOf ? { duplicateOf: input.duplicateOf } : {}),
      }),
    onSuccess: () => {
      setReviewError(null);
      invalidateFeedback();
    },
    onError: (error) => {
      setReviewError(
        isApiError(error) ? error.message : "审核提交失败，请重试",
      );
    },
  });

  /* ---------- 软删 ---------- */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const deleteMutation = useMutation({
    mutationFn: (id: string) => feedbackApi.remove(id),
    onSuccess: () => {
      setConfirmDeleteId(null);
      setSelectedId(null);
      invalidateFeedback();
    },
  });

  /* ---------- 一键导出（按当前筛选导出全部，不分页） ---------- */
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const csv = await feedbackApi.exportCsv({
        ...(statusFilter ? { status: statusFilter as FeedbackStatus } : {}),
        ...(categoryFilter
          ? { category: categoryFilter as FeedbackCategory }
          : {}),
        ...(severityFilter
          ? { severity: severityFilter as FeedbackSeverity }
          : {}),
        ...(debouncedKeyword ? { query: debouncedKeyword } : {}),
        ...(deleted ? { deleted: true } : {}),
      });
      // fetch response.text() 可能剥掉 BOM；补一次确保 Excel 打开中文不乱码
      const content = csv.startsWith("\uFEFF") ? csv : `\uFEFF${csv}`;
      const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `feedback-export-${stamp}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setExportError(
        isApiError(error) ? error.message : "导出失败，请稍后重试",
      );
    } finally {
      setExporting(false);
    }
  };

  const errorBanner: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    padding: `${space.sm}px ${space.md}px`,
    borderRadius: radius.md,
    fontSize: fontSize.sm,
    color: "#DC2626",
    backgroundColor: "rgba(220,38,38,0.08)",
    border: "1px solid rgba(220,38,38,0.22)",
  };

  /* ---------- 抽屉键盘交互（Esc 关闭） ---------- */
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
      data-testid="feedback-page"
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
      {/* 内容滚动层 */}
      <div
        data-testid="feedback-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: `${space.xl}px ${space.xxl}px`,
        }}
      >
        <div
          style={{
            maxWidth: 1200,
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: space.lg,
          }}
        >
          {/* 工具条：状态 Tab + 类别/严重度筛选 + 活跃/已删除 + 搜索 */}
          <div
            data-testid="feedback-toolbar"
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.md,
              flexWrap: "wrap",
            }}
          >
            <SegmentedTabs
              items={STATUS_TABS}
              active={statusFilter}
              onChange={setStatusFilter}
              testId="feedback-status-tabs"
              optionTestId="feedback-status-tab"
            />
            <select
              data-testid="feedback-category-filter"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              style={selectStyle}
            >
              {CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <select
              data-testid="feedback-severity-filter"
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value)}
              style={selectStyle}
            >
              {SEVERITY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <SegmentedTabs
              items={ARCHIVE_TABS}
              active={deleted ? "deleted" : "active"}
              onChange={(k) => setDeleted(k === "deleted")}
              testId="feedback-archive-tabs"
              optionTestId="feedback-archive-tab"
            />
            <button
              type="button"
              data-testid="feedback-export-button"
              onClick={() => void handleExportCsv()}
              disabled={exporting}
              title="按当前筛选条件导出全部反馈为 CSV"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: surface,
                color: neutral[700],
                fontSize: fontSize.sm,
                fontFamily: fontFamily.body,
                cursor: exporting ? "wait" : "pointer",
                opacity: exporting ? 0.6 : 1,
                whiteSpace: "nowrap",
              }}
            >
              {exporting ? "导出中…" : "⤓ 一键导出"}
            </button>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: space.sm,
                flex: 1,
                minWidth: 200,
                maxWidth: 300,
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.md,
                backgroundColor: surface,
                border: `1px solid ${neutral[200]}`,
                boxShadow: shadow.sm,
                marginLeft: "auto",
              }}
            >
              <span
                aria-hidden
                style={{ fontSize: fontSize.lg, color: neutral[500], lineHeight: 1 }}
              >
                ⌕
              </span>
              <input
                data-testid="feedback-search"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索标题/正文…"
                style={{
                  flex: 1,
                  border: "none",
                  outline: "none",
                  backgroundColor: "transparent",
                  fontSize: fontSize.sm,
                  color: neutral[800],
                  fontFamily: fontFamily.body,
                }}
              />
            </div>
          </div>

          {exportError && (
            <div
              data-testid="feedback-export-error"
              role="alert"
              style={errorBanner}
            >
              <span aria-hidden style={{ fontWeight: 700 }}>
                !
              </span>
              {exportError}
              <button
                type="button"
                onClick={() => setExportError(null)}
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
                关闭
              </button>
            </div>
          )}

          {/* 加载/错误/空态 */}
          {listQuery.isError ? (
            <div data-testid="feedback-error" role="alert" style={errorBanner}>
              <span aria-hidden style={{ fontWeight: 700 }}>
                !
              </span>
              {isApiError(listQuery.error)
                ? listQuery.error.message
                : "加载反馈列表失败"}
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
              data-testid="feedback-loading"
              style={{ fontSize: fontSize.sm, color: neutral[500] }}
            >
              加载中…
            </div>
          ) : items.length === 0 ? (
            <div data-testid="feedback-empty">
              <EmptyState
                icon={<span aria-hidden>✎</span>}
                title={
                  debouncedKeyword ? "未找到匹配的反馈" : "暂无平台反馈"
                }
                description={
                  debouncedKeyword
                    ? "换个关键词或放宽筛选条件试试。"
                    : "Agent 在执行任务中遇到平台问题时会通过 vteam_feedback_report 上报到这里。"
                }
              />
            </div>
          ) : (
            <>
              <div
                data-testid="feedback-count"
                style={{ fontSize: fontSize.sm, color: neutral[500] }}
              >
                共 {total} 条{deleted ? "已删除" : ""}反馈
              </div>

              {/* 行式列表 */}
              <div
                data-testid="feedback-list"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: space.sm,
                }}
              >
                {items.map((item) => {
                  const sev = SEVERITY_META[item.severity];
                  const st = STATUS_META[item.status];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`feedback-row-${item.id}`}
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
                          {item.title}
                        </span>
                        <span
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: space.sm,
                            fontSize: fontSize.xs,
                            color: neutral[500],
                          }}
                        >
                          <span>{CATEGORY_LABELS[item.category] ?? item.category}</span>
                          {item.target && (
                            <code
                              style={{
                                fontSize: fontSize.xs,
                                color: neutral[500],
                                backgroundColor: neutral[50],
                                padding: `0 4px`,
                                borderRadius: radius.sm,
                              }}
                            >
                              {item.target}
                            </code>
                          )}
                          <span>{formatTime(item.createdAt)}</span>
                        </span>
                      </div>
                      {sev && <Chip label={sev.label} color={sev.color} bg={sev.bg} />}
                      {st && <Chip label={st.label} color={st.color} bg={st.bg} />}
                    </button>
                  );
                })}
              </div>

              {/* 分页 */}
              {totalPages > 1 && (
                <div
                  data-testid="feedback-pagination"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: space.sm,
                    marginTop: space.md,
                  }}
                >
                  <button
                    type="button"
                    data-testid="page-prev"
                    disabled={page <= 1}
                    onClick={() => setPage(page - 1)}
                    style={{
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: surface,
                      color: page <= 1 ? neutral[300] : neutral[600],
                      fontSize: fontSize.sm,
                      cursor: page <= 1 ? "default" : "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    上一页
                  </button>
                  <span style={{ fontSize: fontSize.sm, color: neutral[500] }}>
                    {page} / {totalPages}
                  </span>
                  <button
                    type="button"
                    data-testid="page-next"
                    disabled={page >= totalPages}
                    onClick={() => setPage(page + 1)}
                    style={{
                      padding: `${space.sm}px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: surface,
                      color: page >= totalPages ? neutral[300] : neutral[600],
                      fontSize: fontSize.sm,
                      cursor: page >= totalPages ? "default" : "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 详情抽屉（absolute 浮层，宿主 = 页面根；铁律 T15 禁 fixed/vh/vw） */}
      {selectedId && selected && (
        <>
          <div
            data-testid="feedback-drawer-overlay"
            onClick={() => setSelectedId(null)}
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: "rgba(15,23,42,0.32)",
              zIndex: 40,
            }}
          />
          <div
            data-testid="feedback-drawer"
            role="dialog"
            aria-label="反馈详情"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              width: `min(${DRAWER_WIDTH}px, 92%)`,
              backgroundColor: "var(--color-surface, #fff)",
              borderLeft: `1px solid ${neutral[200]}`,
              boxShadow: shadow.lg,
              zIndex: 50,
              display: "flex",
              flexDirection: "column",
              ...baseFont,
            }}
          >
            {/* 抽屉头 */}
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
                反馈详情
              </span>
              <button
                type="button"
                data-testid="feedback-drawer-close"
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

            {/* 抽屉正文（内层滚动） */}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "auto",
                padding: `${space.lg}px`,
                display: "flex",
                flexDirection: "column",
                gap: space.lg,
              }}
            >
              {/* 元信息芯片行 */}
              <div
                style={{ display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}
              >
                <Chip
                  label={SEVERITY_META[selected.severity]?.label ?? selected.severity}
                  color={SEVERITY_META[selected.severity]?.color ?? neutral[500]}
                  bg={SEVERITY_META[selected.severity]?.bg ?? neutral[100]}
                />
                <Chip
                  label={STATUS_META[selected.status]?.label ?? selected.status}
                  color={STATUS_META[selected.status]?.color ?? neutral[500]}
                  bg={STATUS_META[selected.status]?.bg ?? neutral[100]}
                />
                <Chip
                  label={CATEGORY_LABELS[selected.category] ?? selected.category}
                  color={neutral[600]}
                  bg={neutral[100]}
                />
              </div>

              {/* 标题 */}
              <div>
                <div style={{ fontSize: fontSize.md, fontWeight: 700, color: neutral[900], marginBottom: space.sm }}>
                  {selected.title}
                </div>
                {selected.target && (
                  <code
                    style={{
                      fontSize: fontSize.xs,
                      color: neutral[500],
                      backgroundColor: neutral[50],
                      padding: `2px 6px`,
                      borderRadius: radius.sm,
                    }}
                  >
                    {selected.target}
                  </code>
                )}
              </div>

              {/* 正文 */}
              <div>
                <div style={sectionLabelStyle}>现象 / 复现 / 期望</div>
                <div
                  style={{
                    whiteSpace: "pre-wrap",
                    fontSize: fontSize.sm,
                    color: neutral[700],
                    lineHeight: 1.7,
                  }}
                >
                  {selected.content}
                </div>
              </div>

              {/* evidence */}
              {evidenceText(selected.evidence) && (
                <div>
                  <div style={sectionLabelStyle}>证据（已脱敏）</div>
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
                    {evidenceText(selected.evidence)}
                  </pre>
                </div>
              )}

              {/* 溯源上下文 */}
              <div>
                <div style={sectionLabelStyle}>溯源</div>
                <dl
                  style={{
                    margin: 0,
                    display: "grid",
                    gridTemplateColumns: "auto 1fr",
                    gap: `${space.xs}px ${space.md}px`,
                    fontSize: fontSize.xs,
                    color: neutral[600],
                  }}
                >
                  <dt style={dtStyle}>上报时间</dt>
                  <dd style={ddStyle}>{formatTime(selected.createdAt)}</dd>
                  <dt style={dtStyle}>上报者</dt>
                  <dd style={ddStyle}>
                    {selected.createdBy ?? "（未解析）"}
                  </dd>
                  {selected.duplicateOf && (
                    <>
                      <dt style={dtStyle}>重复于</dt>
                      <dd style={ddStyle}>{selected.duplicateOf}</dd>
                    </>
                  )}
                  {selected.reviewedAt && (
                    <>
                      <dt style={dtStyle}>最近审核</dt>
                      <dd style={ddStyle}>
                        {formatTime(selected.reviewedAt)}
                        {selected.reviewedBy ? ` · ${selected.reviewedBy}` : ""}
                      </dd>
                    </>
                  )}
                </dl>
              </div>

              {/* 审核备注（只读回显） */}
              {selected.reviewNote && (
                <div>
                  <div style={sectionLabelStyle}>审核备注</div>
                  <div
                    style={{
                      whiteSpace: "pre-wrap",
                      fontSize: fontSize.sm,
                      color: neutral[700],
                      padding: space.md,
                      borderRadius: radius.md,
                      backgroundColor: "var(--color-accent-soft, color-mix(in srgb, var(--color-primary) 6%, transparent))",
                    }}
                  >
                    {selected.reviewNote}
                  </div>
                </div>
              )}

              {/* 审核操作区 */}
              {!selected.deletedAt && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.md,
                    paddingTop: space.md,
                    borderTop: `1px solid ${neutral[100]}`,
                  }}
                >
                  <div style={sectionLabelStyle}>审核操作</div>
                  <div style={{ display: "flex", gap: space.sm, alignItems: "center", flexWrap: "wrap" }}>
                    <select
                      data-testid="feedback-review-status"
                      value={reviewStatus}
                      disabled={reviewMutation.isPending}
                      onChange={(e) => setReviewStatus(e.target.value)}
                      style={{ ...selectStyle, flex: 1 }}
                    >
                      <option value="">不流转状态</option>
                      {STATUS_TRANSITIONS[selected.status].map((s) => (
                        <option key={s} value={s}>
                          流转到「{STATUS_META[s].label}」
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* duplicate 必须带 duplicateOf（server 校验：指向存在的活跃行） */}
                  {reviewStatus === "duplicate" && (
                    <input
                      data-testid="feedback-dup-ref"
                      value={dupRef}
                      onChange={(e) => setDupRef(e.target.value)}
                      placeholder="原始反馈 id（fb_…，必填）"
                      style={{
                        padding: `${space.sm}px ${space.md}px`,
                        borderRadius: radius.md,
                        border: `1px solid ${neutral[200]}`,
                        fontSize: fontSize.sm,
                        color: neutral[800],
                        fontFamily: fontFamily.body,
                      }}
                    />
                  )}
                  <textarea
                    data-testid="feedback-review-note"
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                    rows={3}
                    placeholder="审核备注（拒绝理由/处理说明，可选）"
                    style={{
                      padding: space.md,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      fontSize: fontSize.sm,
                      color: neutral[800],
                      fontFamily: fontFamily.body,
                      resize: "vertical",
                    }}
                  />
                  {reviewMutation.isError && reviewError && (
                    <div role="alert" style={errorBanner}>
                      <span aria-hidden style={{ fontWeight: 700 }}>
                        !
                      </span>
                      {reviewError}
                    </div>
                  )}
                  <div style={{ display: "flex", gap: space.sm }}>
                    <button
                      type="button"
                      data-testid="feedback-review-submit"
                      disabled={
                        reviewMutation.isPending ||
                        (reviewStatus === "duplicate" && !dupRef.trim()) ||
                        (!reviewStatus && !reviewNote.trim())
                      }
                      onClick={() => {
                        reviewMutation.mutate({
                          id: selected.id,
                          ...(reviewStatus
                            ? { status: reviewStatus as FeedbackStatus }
                            : {}),
                          ...(reviewNote ? { reviewNote } : {}),
                          ...(reviewStatus === "duplicate"
                            ? { duplicateOf: dupRef.trim() }
                            : {}),
                        });
                      }}
                      style={{
                        padding: `${space.sm}px ${space.lg}px`,
                        borderRadius: radius.md,
                        border: "none",
                        backgroundColor: "var(--color-accent, var(--color-primary))",
                        color: "#fff",
                        fontSize: fontSize.sm,
                        fontWeight: 600,
                        cursor: reviewMutation.isPending ? "default" : "pointer",
                        opacity: reviewMutation.isPending ? 0.6 : 1,
                        fontFamily: fontFamily.body,
                      }}
                    >
                      {reviewMutation.isPending
                        ? "提交中…"
                        : reviewStatus
                          ? "提交审核"
                          : "保存备注"}
                    </button>
                    <button
                      type="button"
                      data-testid="feedback-delete-btn"
                      onClick={() => setConfirmDeleteId(selected.id)}
                      style={{
                        padding: `${space.sm}px ${space.lg}px`,
                        borderRadius: radius.md,
                        border: `1px solid rgba(220,38,38,0.35)`,
                        backgroundColor: "transparent",
                        color: "#DC2626",
                        fontSize: fontSize.sm,
                        fontWeight: 600,
                        cursor: "pointer",
                        fontFamily: fontFamily.body,
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
              )}
              {selected.deletedAt && (
                <div
                  style={{
                    fontSize: fontSize.sm,
                    color: neutral[500],
                    paddingTop: space.md,
                    borderTop: `1px solid ${neutral[100]}`,
                  }}
                >
                  该反馈已于 {formatTime(selected.deletedAt)} 删除（软删，列表默认不可见）。
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* 软删确认 */}
      <ConfirmDialog
        open={!!confirmDeleteId}
        testid="feedback-delete"
        title="删除这条反馈？"
        description="删除为软删（写 deletedAt），列表默认不可见，可在「已删除」视图查看。用于清理刷屏/无效反馈。"
        confirmLabel="删除"
        submitting={deleteMutation.isPending}
        onClose={() => setConfirmDeleteId(null)}
        onConfirm={() => confirmDeleteId && deleteMutation.mutate(confirmDeleteId)}
      />
    </div>
  );
}

/* ------------------------------ 抽屉内共享样式 ------------------------------ */

const sectionLabelStyle: CSSProperties = {
  fontSize: fontSize.xs,
  fontWeight: 700,
  color: neutral[500],
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  marginBottom: space.sm,
};

const dtStyle: CSSProperties = {
  color: neutral[500],
  fontWeight: 600,
  whiteSpace: "nowrap",
};

const ddStyle: CSSProperties = {
  color: neutral[700],
  wordBreak: "break-all",
  margin: 0,
};
