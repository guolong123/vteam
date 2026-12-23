"use client";

/**
 * 团队级统一文档站（docs-artifacts-merge T8，DB-only）
 * =============================================
 * 路由：/docs?teamId=&taskId=&doc=（团队外壳；无 teamId 渲染团队选择器，不强制跳 /teams）。
 * - 团队/任务双选择：团队列表经 teamsApi.list，任务下拉经 GET /tasks?teamId=（board 页同模式）。
 * - 筛选 chips：分类（全部 + ARTIFACT_CATEGORIES 八类 + 未分类）/ 类型 / 验收，
 *   artifacts 页 pill 范式（data-active 契约保留）。
 * - 数据源只准三处：GET /teams/:id/artifacts（T5 聚合端点，单查询）+
 *   GET /artifacts/:id + GET /artifacts/:id/versions/:version。不做逐任务聚合。
 * - 文档树：聚合端点当前无 parent/children 字段 → 平铺渲染（见 T8 证据的字段核查）。
 * - 内容区：FilePreview 富渲染矩阵（`src/features/docs-site/file-preview.tsx`，
 *   text→md、pdf 沙箱、office 下载卡等全部分支；本页只 import，不内联）。
 * - 版本查看器：全类型可用（artifacts 页切换范式 `‹ vN … ›`，testid 对齐）。
 * - 删除：复用 useDeleteArtifact 语义（hook 本体不动，成功后刷新本页聚合查询）。
 * - SSE：artifact.submitted → refetch（artifacts 页 useRealtimeEvents 模式）。
 * - ?doc= 深链：经 @/src/lib/artifact-slug docIdFor 逐行计算匹配（与 session 页同输入）；
 *   未知 doc → 内容区空态，绝不 404/throw。
 * - T10 消费：本文件默认导出即合站组件（薄别名直接 import）。
 * - T16 团队级原型 + 全宽布局：protos tab 常驻可用；已选具体任务时渲染
 *   `PrototypePanel taskId + initialProtoId`（任务级窄化）；task=all 时渲染
 *   `PrototypePanel teamId + tasks`（团队级：`GET /teams/:id/prototypes`
 *   主端点 + 逐任务聚合回退，条目自带 taskId/taskName，沙箱取选中条目 taskId；
 *   真正为空时面板内 `docs-proto-empty` 空态）。布局：PageWindow fluid 全宽；
 *   树**宽度可拖拽**（useResizableWidth，默认 300 / 200~520，持久化）且**可收起**
 *   （小屏 <1100px 默认收起，收起后正文占满，左侧留一条「文档列表」展开竖条）；
 *   树行两行（标题弹性行 + 任务名次行，分类/版本徽标保留）；
 *   树/查看器 `calc(100vh - 280px)` 视口填充 + 内部滚动，查看器头尾 pinned。
 * - data-testid：docs-shell / docs-team-picker / docs-team-option / docs-filter-bar /
 *   team-filter-select / task-filter-select / category-filter-option /
 *   type-filter-option / accepted-filter-option / docs-tree / docs-tree-item /
 *   docs-viewer-empty / docs-doc-missing / artifact-viewer / artifact-version-switch /
 *   artifact-version-timeline / docs-content-view / docs-delete-button /
 *   docs-loading / docs-error / docs-retry / docs-tab-bar / docs-tab-docs /
 *   docs-tab-protos / docs-proto-empty。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { isApiError } from "@/lib/errors";
import { useAuthStore } from "@/lib/stores/authStore";
import { useRealtimeEvents } from "@/hooks/use-realtime";
import { teamsApi, type TeamDto } from "@/src/api/teams";
import { ARTIFACT_CATEGORIES } from "@/src/lib/artifact-categories";
import { docIdFor } from "@/src/lib/artifact-slug";
import { useDeleteArtifact } from "@/src/features/docs-site/hooks";
import { FilePreview, extractExtFromUrl } from "@/src/features/docs-site/file-preview";
import { DocExportButtons } from "@/src/features/docs-site/doc-export-buttons";
import { ConfirmDialog, EmptyState, PageWindow, QueryErrorState, Skeleton } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import { ResizeHandle } from "@/src/components/teams/ResizeHandle";
import { useResizableWidth } from "@/src/hooks/use-resizable";
import {
  roleText,
  neutral,
  surface,
  border,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";
import { formatDateTime } from "@/lib/datetime-format";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

/** 文档站团队选择页（无 teamId）交互样式 */
const PICKER_CSS = `
.docs-team-card { transition: border-color .15s ease, box-shadow .15s ease, transform .15s ease; }
.docs-team-card:hover { border-color: color-mix(in srgb, var(--color-primary) 38%, var(--color-border)); box-shadow: ${shadow.md}; transform: translateY(-1px); }
.docs-team-card:hover .docs-team-chevron { color: var(--color-accent-text); transform: translateX(2px); }
.docs-team-card:hover .docs-team-option-cta { text-decoration: underline; }
.docs-team-chevron { color: var(--color-neutral-500); transition: color .15s ease, transform .15s ease; }
.docs-back-btn:hover { background: var(--color-neutral-50); color: var(--color-neutral-900); }
`;

/* ------------------------------ 原型面板（T14：旧任务页同款 dynamic ssr:false，首屏不进包） ------------------------------ */
const PrototypePanel = dynamic(
  () => import("@/src/features/docs-site/prototype-panel").then((m) => m.PrototypePanel),
  { ssr: false, loading: () => <div style={{ padding: space.xl, fontSize: fontSize.md, color: neutral[500], fontFamily: fontFamily.body }}>加载原型…</div> },
);

/* ------------------------------ 页面内扩展 token（不动 tokens.ts 基线） ------------------------------ */
/** 产出物 API 类型（对齐 ARTIFACT_TYPES：text/doc/file）。 */
type ArtifactApiType = "text" | "doc" | "file";

/**
 * 产出物类型三色（与 artifacts 页一致：结论文本=紫 / 文档=蓝 / 文件=绿）。
 */
const ARTIFACT_TYPE_THEME: Record<
  ArtifactApiType,
  { color: string; bg: string; border: string }
> = {
  text: { color: "#7C3AED", bg: "rgba(124,58,237,0.10)", border: "rgba(124,58,237,0.22)" },
  doc: { color: "var(--color-accent-text)", bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)", border: "color-mix(in srgb, var(--color-primary) 22%, transparent)" },
  file: { color: "var(--color-success-text)", bg: "rgba(16,185,129,0.10)", border: "rgba(16,185,129,0.28)" },
};

/** 类型中文名（三筛标签 / 类型徽章文案，与 artifacts 页同词）。 */
const ARTIFACT_TYPE_LABEL: Record<ArtifactApiType, string> = {
  text: "结论文本",
  doc: "文档",
  file: "文件",
};

/** 类型筛选项（key 对齐 API type 参数，all=不传）。 */
const TYPE_OPTIONS: { key: string; label: string; type?: ArtifactApiType }[] = [
  { key: "all", label: "全部" },
  { key: "text", label: "结论文本", type: "text" },
  { key: "doc", label: "文档", type: "doc" },
  { key: "file", label: "文件", type: "file" },
];

/** 验收状态筛选项（key 对齐 API accepted 参数 'true'/'false'，all=不传）。 */
const ACCEPTED_OPTIONS: { key: string; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "true", label: "已验收" },
  { key: "false", label: "未验收" },
];

/** 分类筛 key：all=不过滤；uncategorized=前端过滤 category==null；其余透传词表值。 */
const CATEGORY_ALL = "all";
const CATEGORY_UNCATEGORIZED = "uncategorized";
const UNCATEGORIZED_LABEL = "未分类";
const ALL_LABEL = "全部";

/* ------------------------------ API 数据模型（T5 冻结形状） ------------------------------ */
/** GET /tasks?teamId= 条目（任务下拉数据源）。 */
interface TaskItem {
  id: string;
  title: string;
}

/** GET /tasks?teamId= 分页响应。 */
interface TasksResponse {
  items: TaskItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** GET /teams/:id/artifacts 列表项（= toArtifactListItem + taskName，见 T5 证据 §2）。 */
interface TeamArtifactItem {
  id: string;
  taskId: string;
  taskName: string | null;
  type: ArtifactApiType;
  title: string;
  category: string | null;
  currentVersion: number;
  acceptedFlag: boolean;
  authorAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  fileUrl?: string;
  /** 后端派生的文件扩展名（FILE-02，doc/file 版本有；老数据可能没有）。 */
  fileExt?: string;
}

/** GET /teams/:id/artifacts 分页响应。 */
interface TeamArtifactsResponse {
  items: TeamArtifactItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** ArtifactVersionDto（GET /artifacts/:id/versions/:version）。 */
interface ArtifactVersionDto {
  id: string;
  artifactId: string;
  version: number;
  contentRef: string;
  filePath: string | null;
  sha256: string | null;
  acceptedFlag: boolean;
  authorAgentId: string | null;
  changeNote: string | null;
  createdAt: string;
  fileUrl?: string;
  fileName?: string;
  fileExt?: string;
  fileSize?: number | null;
}

/** GET /artifacts/:id：产出物详情 + 全版本列表（升序）。 */
interface ArtifactDetail {
  id: string;
  taskId: string;
  type: ArtifactApiType;
  title: string;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  versions: ArtifactVersionDto[];
}

/* ------------------------------ 徽章组件 ------------------------------ */
/**
 * 徽章展示用的文件扩展名：后端派生的 fileExt 优先，再依次从 fileUrl / 标题提取。
 * 只接受 1~8 位字母数字，避免把标题里的标点（如「（命令、...」）误当成类型。
 */
function artifactFileExt(
  fileExt: string | undefined,
  ...refs: Array<string | undefined>
): string | undefined {
  const candidates = [fileExt, ...refs.map((ref) => extractExtFromUrl(ref ?? ""))];
  return candidates
    .find((ext) => /^[a-z0-9]{1,8}$/.test((ext ?? "").toLowerCase()))
    ?.toLowerCase();
}

/** 产出物类型徽章（text 紫 / doc 蓝 / file 绿；文件类直接展示具体扩展名如 CSV/XLSX/MD）。 */
function ArtifactTypeBadge({
  type,
  fileExt,
}: {
  type: ArtifactApiType;
  fileExt?: string;
}) {
  const t = ARTIFACT_TYPE_THEME[type] ?? ARTIFACT_TYPE_THEME.text;
  const ext = type === "file" ? artifactFileExt(fileExt) : undefined;
  const label = ext ? ext.toUpperCase() : ARTIFACT_TYPE_LABEL[type] ?? type;
  return (
    <span
      data-testid="artifact-type-badge"
      data-type={type}
      data-file-ext={ext}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: `2px ${space.sm}px`,
        borderRadius: radius.sm,
        backgroundColor: t.bg,
        border: `1px solid ${t.border}`,
        color: t.color,
        fontSize: fontSize.xs,
        fontWeight: 500,
        whiteSpace: "nowrap",
        fontFamily: fontFamily.body,
      }}
    >
      {label}
    </span>
  );
}

/** 分类徽章：词表值原样展示；NULL → 「未分类」（灰）。 */
function CategoryBadge({ category }: { category: string | null }) {
  const label = category ?? UNCATEGORIZED_LABEL;
  const classified = category != null;
  return (
    <span
      data-testid="docs-category-badge"
      data-category={category ?? "uncategorized"}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: `2px ${space.sm}px`,
        borderRadius: radius.sm,
        backgroundColor: classified ? "color-mix(in srgb, var(--color-primary) 10%, transparent)" : neutral[100],
        border: `1px solid ${classified ? "color-mix(in srgb, var(--color-primary) 22%, transparent)" : neutral[200]}`,
        color: classified ? "var(--color-accent-text)" : neutral[500],
        fontSize: fontSize.xs,
        fontWeight: 500,
        whiteSpace: "nowrap",
        fontFamily: fontFamily.body,
      }}
    >
      {label}
    </span>
  );
}

/* ------------------------------ 版本查看器（全类型，artifacts 页切换范式） ------------------------------ */
interface VersionViewerProps {
  artifactId: string;
  type: ArtifactApiType;
  title: string;
  onClose: () => void;
}

function VersionViewer({ artifactId, type, title, onClose }: VersionViewerProps) {
  // 当前选中版本：缺省 = currentVersion（detail 返回后可用）；点击版本切换更新
  const [activeVersion, setActiveVersion] = useState<number | null>(null);

  // PDF 截图目标（包裹 FilePreview，透明背景，不改变暗色观感；浅色仅在克隆上强制）
  const captureRef = useRef<HTMLDivElement | null>(null);

  // 版本列表（版本切换 `‹ vN … ›` 数据源）
  const detailQuery = useQuery({
    queryKey: ["artifact-detail", artifactId],
    queryFn: () => api.get<ArtifactDetail>(`/artifacts/${artifactId}`),
  });

  const versions = detailQuery.data?.versions ?? [];
  const current = activeVersion ?? detailQuery.data?.currentVersion ?? null;

  // 单版本详情（内容预览 / 元信息）
  const versionQuery = useQuery({
    queryKey: ["artifact-version", artifactId, current],
    queryFn: () => api.get<ArtifactVersionDto>(`/artifacts/${artifactId}/versions/${current}`),
    enabled: !!current,
  });

  const isDetailError = detailQuery.isError || versionQuery.isError;
  const detailError = (detailQuery.error ?? versionQuery.error) as unknown;

  return (
    <section
      data-testid="artifact-viewer"
      data-artifact-id={artifactId}
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        borderRadius: radius.lg,
        boxShadow: shadow.sm,
        overflow: "hidden",
        ...baseFont,
      }}
    >
      {/* 查看器头部：类型徽章 + 标题 + 版本切换 + 收起 */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
          gap: space.md,
          padding: `${space.md}px ${space.xl}px`,
          borderBottom: `1px solid ${neutral[200]}`,
          backgroundColor: neutral[50],
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
          <ArtifactTypeBadge
            type={type}
            fileExt={artifactFileExt(
              versionQuery.data?.fileExt,
              versionQuery.data?.fileUrl,
              versionQuery.data?.fileName,
              title,
            )}
          />
          <span
            style={{
              fontSize: fontSize.lg,
              fontWeight: 600,
              color: neutral[900],
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {title}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: space.sm }}>
          {versionQuery.data && (
            <DocExportButtons
              captureRef={captureRef}
              type={type}
              version={versionQuery.data}
              title={title}
            />
          )}
          {/**
           * 「下载原文件」并入头部这排动作（2026-11-20）。
           *
           * 它原本渲染在 FilePreview 内部那条工具栏里，**独占一整行**；而本头部
           * 已经有「导出 PDF / 下载 MD」一排名额。并过来可省掉一整行高度给正文
           * （用户实测反馈：上方占位太多，正文被挤）。
           *
           * 仅对文件类（doc/file）且 URL 可访问时显示——text 类没有"原文件"概念。
           */}
          {versionQuery.data && type !== "text" && (() => {
            const originalUrl =
              versionQuery.data.fileUrl ?? versionQuery.data.contentRef ?? "";
            if (!originalUrl.startsWith("/uploads/")) return null;
            return (
              <a
                data-testid="docs-header-download"
                href={originalUrl}
                download={versionQuery.data.fileName || true}
                title="下载原文件"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: space.xs,
                  padding: `2px ${space.md}px`,
                  borderRadius: radius.sm,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: surface,
                  color: "var(--color-accent-text)",
                  fontSize: fontSize.sm,
                  fontWeight: 500,
                  textDecoration: "none",
                  cursor: "pointer",
                  fontFamily: fontFamily.body,
                  whiteSpace: "nowrap",
                }}
              >
                <span aria-hidden style={{ fontSize: fontSize.sm, lineHeight: 1 }}>↓</span>
                下载原文件
              </a>
            );
          })()}
          {/* 版本切换：‹ vN … ›，当前/选中版高亮 */}
          <div
            aria-label="版本切换"
            data-testid="artifact-version-switch"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: space.xs,
              backgroundColor: "var(--color-surface)",
              border: `1px solid ${neutral[200]}`,
              borderRadius: radius.pill,
              padding: `${space.xs}px ${space.sm}px`,
              fontSize: fontSize.xs,
              color: neutral[500],
            }}
          >
            <span aria-hidden style={{ color: neutral[300] }}>‹</span>
            {versions.length === 0 ? (
              <span style={{ color: neutral[500] }}>…</span>
            ) : (
              versions.map((v) => {
                const isActive = v.version === current;
                return (
                  <button
                    key={v.version}
                    type="button"
                    data-version={v.version}
                    data-active={isActive ? "true" : "false"}
                    onClick={() => setActiveVersion(v.version)}
                    style={{
                      padding: "1px 7px",
                      borderRadius: radius.pill,
                      border: "none",
                      backgroundColor: isActive ? roleText.product : "transparent",
                      color: isActive ? "#FFFFFF" : neutral[500],
                      fontWeight: isActive ? 600 : 400,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    v{v.version}
                  </button>
                );
              })
            )}
            <span aria-hidden style={{ color: neutral[300] }}>›</span>
          </div>
          <button
            type="button"
            aria-label="收起"
            onClick={onClose}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              borderRadius: radius.sm,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              color: neutral[500],
              fontSize: fontSize.md,
              lineHeight: 1,
              cursor: "pointer",
              fontFamily: fontFamily.body,
            }}
          >
            ✕
          </button>
        </div>
      </div>

      {/* 内容区：经 FilePreview 富矩阵渲染（text→md / pdf 沙箱 / office 下载卡）；纵向填充 + 内部滚动，头尾元信息常驻 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: `${space.xl}px`,
          fontSize: fontSize.md,
          lineHeight: 1.7,
          color: neutral[700],
          fontFamily: fontFamily.body,
        }}
      >
        {isDetailError ? (
          <div role="alert" style={{ color: "var(--color-danger-text)", fontSize: fontSize.md }}>
            {isApiError(detailError) ? detailError.message : "加载版本内容失败"}
          </div>
        ) : versionQuery.isPending ? (
          <span style={{ color: neutral[500] }}>加载中…</span>
        ) : versionQuery.data ? (
          <div
            ref={captureRef}
            data-testid="docs-pdf-capture"
            style={{
              background: "transparent",
              // 让富预览（office / PDF）能撑满内容区：内容区是 flex:1 的定高容器，
              // 这里给到 100% 高度 + flex 列，子级才能用 flex/height:100% 铺满。
              // 文本/markdown/图片仍是内容自适应（不会被拉伸）。
              height: "100%",
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            {/* hideDownloadToolbar：下载入口已并入查看器头部，省掉预览内部那整行 */}
            <FilePreview
              version={versionQuery.data}
              type={type}
              title={title}
              hideDownloadToolbar
            />
          </div>
        ) : null}
      </div>

      {/* 底部元信息：当前版本 + 版本时间线（当前版本在前） */}
      <div
        data-testid="artifact-version-timeline"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
          gap: space.md,
          padding: `${space.md}px ${space.xl}px`,
          borderTop: `1px dashed ${neutral[200]}`,
          fontSize: fontSize.xs,
          color: neutral[500],
        }}
      >
        <span>
          当前版本：<strong style={{ color: neutral[600] }}>v{current ?? "?"}</strong>
          {versionQuery.data?.changeNote ? ` · ${versionQuery.data.changeNote}` : ""}
        </span>
        <span style={{ textAlign: "right" }}>
          {[...versions]
            .reverse()
            .map((v) => `v${v.version} · ${formatDateTime(v.createdAt)}`)
            .join("　→　") || "暂无版本历史"}
        </span>
      </div>
    </section>
  );
}

/* ------------------------------ 文档树行（平铺；删除沿 doc-explorer 交互） ------------------------------ */
interface DocTreeRowProps {
  item: TeamArtifactItem;
  docSlug: string;
  active: boolean;
  onSelect: () => void;
  onDeleted: (deletedId: string) => void;
}

function DocTreeRow({ item, docSlug, active, onSelect, onDeleted }: DocTreeRowProps) {
  const [hover, setHover] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // 复用 useDeleteArtifact 语义（hook 本体不动）：行所属 taskId 作用域 + 成功后刷新聚合查询
  const deleteMutation = useDeleteArtifact(item.taskId);
  const queryClient = useQueryClient();

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDelete(true);
  };

  return (
    <>
    <div
      data-testid="docs-tree-item"
      data-doc-id={docSlug}
      data-artifact-id={item.id}
      data-active={active ? "true" : "false"}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: "flex",
        alignItems: "center",
        gap: space.sm,
        borderRadius: radius.md,
        border: `1px solid ${active ? roleText.product : neutral[200]}`,
        backgroundColor: active ? "color-mix(in srgb, var(--color-primary) 8%, transparent)" : "var(--color-surface)",
        padding: `${space.sm}px ${space.md}px`,
        ...baseFont,
      }}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "page" : undefined}
        style={{
          display: "flex",
          minWidth: 0,
          flex: 1,
          flexDirection: "column",
          gap: 2,
          border: "none",
          background: "transparent",
          padding: 0,
          textAlign: "left",
          cursor: "pointer",
          fontFamily: fontFamily.body,
        }}
      >
        <span style={{ display: "flex", minWidth: 0, alignItems: "center", gap: space.sm }}>
          <ArtifactTypeBadge
            type={item.type}
            fileExt={artifactFileExt(item.fileExt, item.fileUrl, item.title)}
          />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: fontSize.md,
              fontWeight: active ? 600 : 500,
              color: active ? "var(--color-accent-text)" : neutral[700],
            }}
          >
            {item.title}
          </span>
        </span>
        <span style={{ display: "flex", minWidth: 0, alignItems: "center", gap: space.sm }}>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: fontSize.xs,
              color: neutral[500],
            }}
          >
            {item.taskName ?? ""}
          </span>
          <CategoryBadge category={item.category} />
          <span
            style={{
              flexShrink: 0,
              fontSize: fontSize.xs,
              fontWeight: 600,
              color: neutral[500],
              backgroundColor: neutral[200],
              padding: "1px 6px",
              borderRadius: radius.pill,
            }}
          >
            v{item.currentVersion}
          </span>
        </span>
      </button>
      <button
        type="button"
        data-testid="docs-delete-button"
        aria-label={`删除 ${item.title}`}
        onClick={handleDelete}
        disabled={deleteMutation.isPending}
        style={{
          flexShrink: 0,
          width: 22,
          height: 22,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.sm,
          border: "none",
          cursor: deleteMutation.isPending ? "default" : "pointer",
          backgroundColor: hover ? "rgba(220,38,38,0.10)" : "transparent",
          color: hover ? "var(--color-danger-text)" : neutral[300],
          opacity: hover ? 1 : 0,
          transition: "opacity .15s, background-color .15s, color .15s",
          fontSize: fontSize.sm,
          lineHeight: 1,
        }}
      >
        <span aria-hidden>✕</span>
      </button>
    </div>
    <ConfirmDialog
      open={confirmDelete}
      testid="confirm-delete-doc"
      title="删除文档"
      description={`确定删除文档「${item.title}」？删除后不可恢复。`}
      confirmLabel="删除"
      pendingLabel="删除中…"
      submitting={deleteMutation.isPending}
      onClose={() => {
        if (!deleteMutation.isPending) setConfirmDelete(false);
      }}
      onConfirm={() =>
        deleteMutation.mutate(item.id, {
          onSuccess: () => {
            setConfirmDelete(false);
            queryClient.invalidateQueries({ queryKey: ["team-artifacts"] });
            onDeleted(item.id);
          },
          onError: () => setConfirmDelete(false),
        })
      }
    />
    </>
  );
}

/* ------------------------------ 筛选 pill（artifacts 页范式，data-active 保留） ------------------------------ */
/** 筛选组：小标签 + chip 组，解决同名「全部」不可分辨的问题（视觉优化清单 AES-13） */
function FilterGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
      <span style={{ fontSize: fontSize.xs, color: neutral[500], whiteSpace: "nowrap" }}>{label}</span>
      {children}
    </div>
  );
}

function FilterPills({
  testId,
  options,
  activeKey,
  onChange,
}: {
  testId: string;
  options: { key: string; label: string }[];
  activeKey: string;
  onChange: (key: string) => void;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "nowrap", flexShrink: 0 }}>
      {options.map((opt) => {
        const isActive = opt.key === activeKey;
        return (
          <button
            key={opt.key}
            type="button"
            data-testid={testId}
            data-key={opt.key}
            data-active={isActive ? "true" : "false"}
            onClick={() => onChange(opt.key)}
            style={{
              padding: `3px ${space.md}px`,
              borderRadius: radius.pill,
              fontSize: fontSize.sm,
              flexShrink: 0,
              // 选中态统一为「青边 + 浅青底 + 青字」（视觉优化清单 AES-13）：
              // 此前是实心青底白字，与侧栏竖条、Tab 下划线构成第三套选中语言；
              // 且底色误用了 accent-text 变量（暗色下是提亮值），暗色必然白字压浅底。
              border: `1px solid ${isActive ? "var(--color-accent-text)" : neutral[200]}`,
              backgroundColor: isActive ? "var(--color-accent-soft)" : "var(--color-surface)",
              color: isActive ? "var(--color-accent-text)" : neutral[600],
              fontWeight: isActive ? 600 : 400,
              cursor: "pointer",
              fontFamily: fontFamily.body,
              transition: "background-color .15s ease, color .15s ease",
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------ 页面（AppShell 内容区；T10 薄别名直接 import 本默认导出） ------------------------------ */
/** 小屏阈值：低于此宽度时文档树默认收起（否则 440px 固定树会把正文挤到不可读）。 */
const DOCS_COMPACT_BREAKPOINT = 1100;

export default function DocsUnifiedPage() {
  const user = useAuthStore((s) => s.user);
  const userId = user?.id;
  const router = useRouter();

  /**
   * 文档树宽度（可拖拽 + localStorage 持久化）：
   * 原实现固定 `width: 440`，在小屏上比正文还宽。改为：
   * - 默认 300px（比 440 明显收窄），可拖到 200~520；
   * - 拖拽方向 inverse：树在左侧，拖它的**右缘**，右移=变宽，与 team session 页一致；
   * - 收起状态单独持久化（collapsed 只记开关，不记宽度，展开即复用上次宽度）。
   */
  const docsTree = useResizableWidth({
    storageKey: "docs-tree-width",
    defaultWidth: 300,
    min: 200,
    max: 520,
    direction: "normal",
  });
  /**
   * 树收起开关（默认：宽屏展开、小屏收起）。
   * 首次进入按当前视口宽度判定；用户手动切过后以用户选择为准（localStorage 持久化）。
   */
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(false);
  const treePrefLoadedRef = useRef(false);
  useEffect(() => {
    if (treePrefLoadedRef.current) return;
    treePrefLoadedRef.current = true;
    const saved = window.localStorage.getItem("docs-tree-collapsed");
    if (saved === "1" || saved === "0") {
      setTreeCollapsed(saved === "1");
      return;
    }
    setTreeCollapsed(window.innerWidth < DOCS_COMPACT_BREAKPOINT);
  }, []);
  const toggleTreeCollapsed = () => {
    setTreeCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("docs-tree-collapsed", next ? "1" : "0");
      } catch {
        // localStorage 不可用（隐私模式）→ 仅本次会话生效
      }
      return next;
    });
  };

  // 筛选栏横向滚动可视提示：边缘出现左右箭头，避免 20+ chips 被截断却无感知
  const filterBarRef = useRef<HTMLDivElement | null>(null);
  const [filterScroll, setFilterScroll] = useState({ left: false, right: false });
  const updateFilterScroll = () => {
    const el = filterBarRef.current;
    if (!el) return;
    setFilterScroll({
      left: el.scrollLeft > 2,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 2,
    });
  };
  // URL 状态：?teamId=&taskId=&doc=（effect 内读 window，避免 SSR 水合不一致；artifacts 页同模式）
  const [teamId, setTeamId] = useState<string | null>(null);
  const [urlReady, setUrlReady] = useState(false);
  // 筛选状态（默认全部；taskId=all/缺省 = 全团队）
  const [taskKey, setTaskKey] = useState("all");
  const [typeKey, setTypeKey] = useState("all");
  const [categoryKey, setCategoryKey] = useState(CATEGORY_ALL);
  const [acceptedKey, setAcceptedKey] = useState("all");
  // 选中文档（?doc= slug；null = 未选）
  const [docSlug, setDocSlug] = useState<string | null>(null);
  // 文档/原型双 tab（T14 回补：testid 沿用旧任务页契约；?proto= 存在即激活原型 tab，
  // 与 ?doc= 共存时初始以 ?proto= 为准，挂载后以最后点击为准）
  const [tab, setTab] = useState<"docs" | "protos">("docs");
  const [protoParam, setProtoParam] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setTeamId(q.get("teamId"));
    const tk = q.get("taskId");
    if (tk) setTaskKey(tk);
    const d = q.get("doc");
    if (d) setDocSlug(d);
    const p = q.get("proto");
    if (p) {
      setProtoParam(p);
      setTab("protos");
    }
    setUrlReady(true);
  }, []);

  /** URL 驱动：筛选/选择变化 → replace 查询串（链接可分享；proto 透传保留）。 */
  const syncUrl = (next: { teamId?: string | null; taskId?: string; doc?: string | null; proto?: string | null }) => {
    const q = new URLSearchParams(window.location.search);
    const t = next.teamId !== undefined ? next.teamId : teamId;
    if (t) q.set("teamId", t);
    else q.delete("teamId");
    const tk = next.taskId !== undefined ? next.taskId : taskKey;
    if (tk && tk !== "all") q.set("taskId", tk);
    else q.delete("taskId");
    const d = next.doc !== undefined ? next.doc : docSlug;
    if (d) q.set("doc", d);
    else q.delete("doc");
    const p = next.proto !== undefined ? next.proto : protoParam;
    if (p) q.set("proto", p);
    else q.delete("proto");
    const qs = q.toString();
    router.replace(`/docs${qs ? `?${qs}` : ""}`);
  };

  // 团队列表：团队选择器 + 团队名数据源（teamsApi.list，团队选择器无 teamId 时用）
  const teamsQuery = useQuery({
    queryKey: ["docs-teams"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: !!userId,
  });
  const teams: TeamDto[] = teamsQuery.data?.items ?? [];
  const teamName = teams.find((t) => t.id === teamId)?.name;

  // 任务列表：任务下拉数据源（GET /tasks?teamId=，board 页同模式）
  const tasksQuery = useQuery({
    queryKey: ["docs-tasks", teamId],
    queryFn: () =>
      api.get<TasksResponse>("/tasks", {
        query: { teamId: teamId!, page: 1, pageSize: 100 },
      }),
    enabled: !!userId && !!teamId,
  });
  const tasks = tasksQuery.data?.items ?? [];

  // 筛选栏横向滚动可视提示（依赖任务/团队数据与 tab 变化后重新测量）
  useEffect(() => {
    updateFilterScroll();
    const el = filterBarRef.current;
    el?.addEventListener("scroll", updateFilterScroll, { passive: true });
    window.addEventListener("resize", updateFilterScroll);
    return () => {
      el?.removeEventListener("scroll", updateFilterScroll);
      window.removeEventListener("resize", updateFilterScroll);
    };
  }, [tab, teamId, tasks.length, teams.length, treeCollapsed]);


  // 原型数量徽标：已选具体任务 → 任务级计数；全团队 → 团队级计数（T16 团队级原型 tab）。
  const protoCountQuery = useQuery({
    queryKey: ["docs-proto-count", taskKey],
    queryFn: () => api.get<{ items: unknown[] }>(`/docs-site/${taskKey}/prototypes`),
    enabled: !!userId && taskKey !== "all",
    retry: false,
  });
  const teamProtoCountQuery = useQuery({
    queryKey: ["team-proto-count", teamId],
    queryFn: () => api.get<{ items: unknown[] }>(`/teams/${teamId}/prototypes`),
    enabled: !!userId && !!teamId && taskKey === "all",
    retry: false,
  });
  const taskProtoCount = Array.isArray(protoCountQuery.data?.items) ? protoCountQuery.data.items.length : undefined;
  const teamProtoCount = Array.isArray(teamProtoCountQuery.data?.items) ? teamProtoCountQuery.data.items.length : undefined;
  const protoCount = taskKey === "all" ? teamProtoCount : taskProtoCount;

  // 聚合查询：ONE 团队端点查询（分类/类型/验收走请求参数；未分类走前端过滤）
  const teamArtifactsQuery = useQuery({
    queryKey: ["team-artifacts", teamId, taskKey, typeKey, categoryKey, acceptedKey] as const,
    queryFn: () =>
      api.get<TeamArtifactsResponse>(`/teams/${teamId}/artifacts`, {
        query: {
          taskId: taskKey === "all" ? undefined : taskKey,
          type: typeKey === "all" ? undefined : typeKey,
          category: categoryKey === CATEGORY_ALL || categoryKey === CATEGORY_UNCATEGORIZED ? undefined : categoryKey,
          accepted: acceptedKey === "all" ? undefined : acceptedKey,
          page: 1,
          pageSize: 100,
        },
      }),
    enabled: !!userId && !!teamId,
  });

  const { data, isPending, isError, error, refetch } = teamArtifactsQuery;
  const rawItems = data?.items ?? [];
  // 未分类（category IS NULL）无服务端过滤参数 → 前端过滤（仍是单查询）
  const items =
    categoryKey === CATEGORY_UNCATEGORIZED ? rawItems.filter((a) => a.category == null) : rawItems;

  // SSE 实时刷新：artifact.submitted → 重取聚合列表（artifacts 页模式，不做 taskId 过滤）
  useRealtimeEvents({ onArtifactSubmitted: () => { refetch(); } });

  // ?doc= 解析：逐行 docIdFor(title, id, 全量) 匹配（与 session 页同输入）；未知 → 空态
  const slugBases = items.map((a) => ({ id: a.id, title: a.title }));
  const slugOf = (a: TeamArtifactItem) => docIdFor(a.title, a.id, slugBases);
  const selected = docSlug ? items.find((a) => slugOf(a) === docSlug) ?? null : null;
  const docMissing = docSlug != null && items.length > 0 && selected == null;

  // 筛选联动：任一变化 → 清除选中（选中项可能已不在结果集；artifacts 页同模式）
  const handleTeamChange = (v: string) => {
    setTeamId(v || null);
    setTaskKey("all");
    setDocSlug(null);
    setProtoParam(null);
    syncUrl({ teamId: v || null, taskId: "all", doc: null, proto: null });
  };
  const handleTaskChange = (v: string) => {
    setTaskKey(v);
    setDocSlug(null);
    setProtoParam(null);
    syncUrl({ taskId: v, doc: null, proto: null });
  };
  const handleTypeChange = (v: string) => {
    setTypeKey(v);
    setDocSlug(null);
    syncUrl({ doc: null });
  };
  const handleCategoryChange = (v: string) => {
    setCategoryKey(v);
    setDocSlug(null);
    syncUrl({ doc: null });
  };
  const handleAcceptedChange = (v: string) => {
    setAcceptedKey(v);
    setDocSlug(null);
    syncUrl({ doc: null });
  };
  const handleSelect = (slug: string) => {
    setDocSlug(slug);
    syncUrl({ doc: slug });
  };
  // tab 切换：只切显隐 + 落 URL 快照（?doc=/?proto= 双保留，筛选/选择全保留）。
  // 原型 tab 团队级可用（T16）：task=all 时列全团队原型，不再设 disabled。
  const handleTabDocs = () => {
    setTab("docs");
    syncUrl({});
  };
  const handleTabProtos = () => {
    setTab("protos");
    syncUrl({});
  };
  const handleCloseViewer = () => {
    setDocSlug(null);
    syncUrl({ doc: null });
  };
  const handleDeleted = (deletedId: string) => {
    if (selected?.id === deletedId) handleCloseViewer();
    else refetch();
  };

  // 分类 chips 选项：全部 + 八类（import 词表）+ 未分类（仅这两枚 UI 标签可驻留本文件）
  const categoryOptions = [
    { key: CATEGORY_ALL, label: ALL_LABEL },
    ...ARTIFACT_CATEGORIES.map((c) => ({ key: c, label: c })),
    { key: CATEGORY_UNCATEGORIZED, label: UNCATEGORIZED_LABEL },
  ];

  /**
   * 返回上一页：有应用内历史则 history back（从会话页/看板跳来的常规路径）；
   * 直接打开或刷新（无应用内历史）时回落到会话页（有 teamId）或看板——避免 history back
   * 把用户弹出应用。
   */
  /**
   * 返回（2026-11-20 修订）：**优先回会话页**，不再 history.back 回到简陋的团队选择列表。
   *
   * 旧实现用 `router.back()`：从会话页点开文件 → 返回没问题；但如果用户是从
   * 附件清单/深链直接进来，back 会落到 `/docs`（没有 teamId 的那个"选择一个团队"
   * 简陋列表页）——用户明确反馈"返回时返回到了一个简陋的文档站"。
   *
   * 现在：有 teamId 就回该团队的会话页（文件都是团队/任务的产物，会话页是自然归属）；
   * 没有 teamId（团队选择器页）才回团队列表。
   */
  const handleDocsBack = () => {
    if (teamId) {
      router.push(`/teams/${teamId}/session`);
      return;
    }
    router.push("/teams");
  };

  return (
    <PageWindow
      testId="docs-shell"
      fluid
      // 工作区页：撑满可用高度 + 收紧内边距/区块间距（顶部精简后正文要多占空间）
      fill
      gap={space.sm}
      style={{
        backgroundColor: teamId ? neutral[100] : "var(--color-bg)",
        padding: `${space.md}px ${space.lg}px`,
        ...baseFont,
      }}
    >
      <style>{PICKER_CSS}</style>
      {/* 头部（团队文档站视图）：团队名/文档站标题 + 内容页签 + 返回（页签内联，省掉一整行高度） */}
      {teamId && (
      <div
        data-testid="docs-title"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.md, minWidth: 0 }}>
          <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800], whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, flex: "0 1 auto" }}>
            {teamId ? (teamName ? `${teamName} · 文档站` : "文档站") : "文档站"}
          </div>
          {teamId && (
            <div
              data-testid="docs-tab-bar"
              role="tablist"
              aria-label="文档站内容"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 2,
                borderRadius: radius.md,
                border: `1px solid ${border}`,
                backgroundColor: neutral[100],
                padding: 2,
                flexShrink: 0,
              }}
            >
              <button type="button" role="tab" aria-selected={tab === "docs"} data-testid="docs-tab-docs" data-active={tab === "docs" ? "true" : "false"} onClick={handleTabDocs} style={{ display: "flex", alignItems: "center", gap: 5, borderRadius: radius.sm, padding: "3px 10px", fontSize: fontSize.sm, fontWeight: 500, cursor: "pointer", border: "none", fontFamily: fontFamily.body, transition: "background .15s, color .15s", ...(tab === "docs" ? { backgroundColor: surface, color: neutral[900], boxShadow: "0 1px 2px rgba(15,23,42,.06)" } : { backgroundColor: "transparent", color: neutral[500] }) }}>
                <svg viewBox="0 0 24 24" style={{ width: 13, height: 13 }} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 20h16M6 20V8l6-4 6 4v12M10 20v-6h4v6" /></svg>文档
              </button>
              <button type="button" role="tab" aria-selected={tab === "protos"} data-testid="docs-tab-protos" data-active={tab === "protos" ? "true" : "false"} onClick={handleTabProtos} style={{ display: "flex", alignItems: "center", gap: 5, borderRadius: radius.sm, padding: "3px 10px", fontSize: fontSize.sm, fontWeight: 500, border: "none", fontFamily: fontFamily.body, transition: "background .15s, color .15s", cursor: "pointer", ...(tab === "protos" ? { backgroundColor: surface, color: neutral[900], boxShadow: "0 1px 2px rgba(15,23,42,.06)" } : { backgroundColor: "transparent", color: neutral[500] }) }}>
                <svg viewBox="0 0 24 24" style={{ width: 13, height: 13 }} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>原型
                {typeof protoCount === "number" && protoCount > 0 && <span style={{ borderRadius: radius.pill, backgroundColor: neutral[200], padding: "0 5px", fontSize: 12, fontWeight: 600, lineHeight: "14px", color: neutral[600] }}>{protoCount}</span>}
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          data-testid="docs-back"
          onClick={handleDocsBack}
          title="返回上一页"
          style={{
            flexShrink: 0,
            display: "inline-flex",
            alignItems: "center",
            gap: space.xs,
            padding: `${space.xs}px ${space.md}px`,
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[700],
            fontSize: fontSize.sm,
            cursor: "pointer",
            fontFamily: fontFamily.body,
            whiteSpace: "nowrap",
          }}
        >
          ← 返回
        </button>
      </div>
      )}

      {/* 无 teamId → 团队选择器（不强制跳 /teams） */}
      {!urlReady || !userId ? (
        <div data-testid="docs-loading" style={{ fontSize: fontSize.md, color: neutral[500], padding: `${space.xl}px 0` }}>
          加载中…
        </div>
      ) : !teamId ? (
        <div style={{ width: "100%", maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              data-testid="docs-back"
              onClick={handleDocsBack}
              title="返回上一页"
              className="docs-back-btn"
              style={{
                flexShrink: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: space.xs,
                padding: `${space.xs}px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[700],
                fontSize: fontSize.sm,
                cursor: "pointer",
                fontFamily: fontFamily.body,
                whiteSpace: "nowrap",
                transition: "background-color .15s ease, color .15s ease",
              }}
            >
              <Icon name="arrow-left" size={14} />
              返回
            </button>
          </div>

          {/* 选择页头：图标 + 标题 + 说明（此前只有一行 13px 文案，缺乏页面主次） */}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", padding: `${space.lg}px ${space.md}px ${space.xxl}px` }}>
            <div
              aria-hidden
              style={{
                width: 52,
                height: 52,
                borderRadius: radius.lg,
                backgroundColor: "color-mix(in srgb, var(--color-primary) 8%, var(--color-surface))",
                border: "1px solid color-mix(in srgb, var(--color-primary) 16%, transparent)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--color-accent-text)",
              }}
            >
              <Icon name="file-text" size={24} strokeWidth={1.6} />
            </div>
            <div
              data-testid="docs-title"
              style={{
                marginTop: space.lg,
                fontFamily: fontFamily.display,
                fontSize: 24,
                fontWeight: 700,
                color: neutral[900],
                letterSpacing: "-.01em",
              }}
            >
              文档站
            </div>
            <div style={{ marginTop: space.sm, fontSize: fontSize.md, color: neutral[500], lineHeight: 1.6 }}>
              选择一个团队，查看其产出物文档与原型预览
            </div>
            {teams.length > 0 && (
              <div
                data-testid="docs-team-count"
                style={{ marginTop: space.sm, fontSize: fontSize.xs, color: neutral[500], padding: `2px 10px`, borderRadius: radius.pill, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}
              >
                共 {teams.length} 个团队
              </div>
            )}
          </div>

          {teamsQuery.isPending ? (
            <div
              data-testid="docs-team-picker-loading"
              aria-busy="true"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
                gap: space.md,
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
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    boxShadow: shadow.sm,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
                    <Skeleton width={40} height={40} radius={10} />
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                      <Skeleton width="52%" height={14} />
                      <Skeleton width="78%" height={11} />
                    </div>
                  </div>
                  <Skeleton width="100%" height={10} />
                </div>
              ))}
            </div>
          ) : teamsQuery.isError ? (
            <QueryErrorState
              testid="docs-error"
              retryTestid="docs-retry"
              message={isApiError(teamsQuery.error) ? teamsQuery.error.message : "加载团队失败"}
              onRetry={() => void teamsQuery.refetch()}
            />
          ) : teams.length === 0 ? (
            <EmptyState
              title="暂无团队"
              description="你还没有加入任何团队，先创建或加入团队后再查看文档"
              icon={<Icon name="file-text" size={24} strokeWidth={1.5} />}
              action={
                <Link
                  href="/teams"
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
                  创建或加入团队
                </Link>
              }
            />
          ) : (
            <div
              data-testid="docs-team-picker"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))",
                gap: space.md,
              }}
            >
              {teams.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  data-testid="docs-team-option"
                  data-team-id={t.id}
                  onClick={() => handleTeamChange(t.id)}
                  className="docs-team-card"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: space.sm,
                    padding: `${space.lg}px`,
                    borderRadius: radius.lg,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    boxShadow: shadow.sm,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                    textAlign: "left",
                    minWidth: 0,
                  }}
                >
                  <span style={{ display: "flex", alignItems: "flex-start", gap: space.md, width: "100%", minWidth: 0 }}>
                    <span
                      aria-hidden
                      style={{
                        width: 40,
                        height: 40,
                        borderRadius: radius.md,
                        backgroundImage: "linear-gradient(135deg, var(--color-brand-fill-hover), var(--color-brand-fill))",
                        color: "#FFFFFF",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: fontSize.lg,
                        fontWeight: 700,
                        flexShrink: 0,
                      }}
                    >
                      {t.name.slice(0, 1)}
                    </span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: fontSize.lg, fontWeight: 600, color: neutral[800], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {t.name}
                      </span>
                      <span
                        style={{
                          display: "-webkit-box",
                          marginTop: 2,
                          fontSize: fontSize.xs,
                          color: neutral[500],
                          lineHeight: 1.6,
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                        }}
                      >
                        {t.description || "暂无团队描述"}
                      </span>
                    </span>
                    <span className="docs-team-chevron" style={{ display: "inline-flex", flexShrink: 0, marginTop: 2 }}>
                      <Icon name="chevron-right" size={18} />
                    </span>
                  </span>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: space.sm,
                      width: "100%",
                      paddingTop: space.sm,
                      borderTop: `1px solid ${neutral[100]}`,
                      fontSize: fontSize.xs,
                      color: neutral[500],
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <Icon name="teams" size={12} />
                      {t.members?.length ?? 0} 位成员
                    </span>
                    <span style={{ flex: 1 }} />
                    <span className="docs-team-option-cta" style={{ color: "var(--color-accent-text)", fontWeight: 600 }}>
                      查看文档与原型 →
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {tab === "docs" ? (
          <>
          {/* 筛选栏：团队/任务双选择 + 分类/类型/验收 chips */}
          <div style={{ display: "flex", alignItems: "center", gap: space.xs, minWidth: 0 }}>
            {filterScroll.left && (
              <button
                type="button"
                data-testid="docs-filter-scroll-left"
                aria-label="向左滚动筛选项"
                title="向左滚动筛选项"
                onClick={() => filterBarRef.current?.scrollBy({ left: -260, behavior: "smooth" })}
                style={{
                  flexShrink: 0,
                  width: 26,
                  height: 26,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: radius.sm,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  cursor: "pointer",
                }}
              >
                <Icon name="chevron-left" size={14} />
              </button>
            )}
          <div
            ref={filterBarRef}
            data-testid="docs-filter-bar"
            style={{
              display: "flex",
              alignItems: "center",
              gap: space.sm,
              flex: 1,
              minWidth: 0,
              // 单行 + 横向滚动：此前 flexWrap 会把 20 多个 chip 折成 2~3 行，
              // 顶部白吃 80~120px 高度（用户反馈"上面占太多、正文没了"）
              flexWrap: "nowrap",
              overflowX: "auto",
              scrollbarWidth: "thin",
              scrollBehavior: "smooth",
              paddingBottom: 2,
            }}
          >
            {/* 团队选择 */}
            <select
              data-testid="team-filter-select"
              value={teamId}
              onChange={(e) => handleTeamChange(e.target.value)}
              disabled={teamsQuery.isPending || teams.length === 0}
              style={{
                padding: `3px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[700],
                fontSize: fontSize.sm,
                fontFamily: fontFamily.body,
                flexShrink: 0,
                cursor: teamsQuery.isPending || teams.length === 0 ? "default" : "pointer",
                maxWidth: 200,
              }}
            >
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>

            {/* 任务下拉（该团队任务列表；all = 全团队） */}
            <select
              data-testid="task-filter-select"
              value={taskKey}
              onChange={(e) => handleTaskChange(e.target.value)}
              disabled={tasksQuery.isPending || tasks.length === 0}
              style={{
                padding: `3px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[700],
                fontSize: fontSize.sm,
                fontFamily: fontFamily.body,
                flexShrink: 0,
                cursor: tasksQuery.isPending || tasks.length === 0 ? "default" : "pointer",
                maxWidth: 200,
              }}
            >
              <option value="all">全部任务</option>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>

            {/* 三组筛选各带组名（视觉优化清单 AES-13）：此前三组都有「全部」且无组名，
                同一条栏里出现 3 个同名 chip，用户分不清在控制哪一维。 */}
            <FilterGroup label="分类">
              <FilterPills
                testId="category-filter-option"
                options={categoryOptions}
                activeKey={categoryKey}
                onChange={handleCategoryChange}
              />
            </FilterGroup>
            <FilterGroup label="类型">
              <FilterPills
                testId="type-filter-option"
                options={TYPE_OPTIONS}
                activeKey={typeKey}
                onChange={handleTypeChange}
              />
            </FilterGroup>
            <FilterGroup label="验收">
              <FilterPills
                testId="accepted-filter-option"
                options={ACCEPTED_OPTIONS}
                activeKey={acceptedKey}
                onChange={handleAcceptedChange}
              />
            </FilterGroup>
          </div>
            {filterScroll.right && (
              <button
                type="button"
                data-testid="docs-filter-scroll-right"
                aria-label="向右滚动筛选项"
                title="还有更多筛选，向右滚动"
                onClick={() => filterBarRef.current?.scrollBy({ left: 260, behavior: "smooth" })}
                style={{
                  flexShrink: 0,
                  width: 26,
                  height: 26,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: radius.sm,
                  border: `1px solid ${neutral[200]}`,
                  backgroundColor: "var(--color-surface)",
                  color: neutral[600],
                  cursor: "pointer",
                  boxShadow: shadow.sm,
                }}
              >
                <Icon name="chevron-right" size={14} />
              </button>
            )}
          </div>

          {/* 主体：文档树（左）+ 内容查看（右）；双栏视口填充 + 各自内部滚动 */}
          <div
            className="docs-main-row"
            style={{
              display: "flex",
              gap: treeCollapsed ? space.md : 0,
              alignItems: "stretch",
              flex: 1,
              minHeight: 0,
            }}
          >
            {/* 文档树收起后的「展开」竖条：始终可见，保证能从收起态恢复 */}
            {treeCollapsed && (
              <div className="docs-tree-rail" style={{ display: "flex", flexDirection: "column", gap: space.xs, flexShrink: 0, width: 36 }}>
                <button
                  type="button"
                  data-testid="docs-tree-toggle"
                  data-collapsed="true"
                  onClick={toggleTreeCollapsed}
                  title="展开文档列表"
                  aria-label="展开文档列表"
                  aria-expanded={false}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: space.xs,
                    padding: `${space.md}px 0`,
                    borderRadius: radius.md,
                    border: `1px solid ${neutral[200]}`,
                    backgroundColor: "var(--color-surface)",
                    color: neutral[600],
                    fontSize: fontSize.sm,
                    cursor: "pointer",
                    fontFamily: fontFamily.body,
                  }}
                >
                  <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>▸</span>
                  <span style={{ writingMode: "vertical-rl", fontSize: fontSize.xs, letterSpacing: 1 }}>文档列表</span>
                </button>
              </div>
            )}

            {/* 文档树：聚合端点无层级字段 → 平铺（宽度可拖拽 / 可收起） */}
            {!treeCollapsed && (
              <div
                data-testid="docs-tree"
                style={{
                  width: docsTree.width,
                  flexShrink: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: space.sm,
                  minHeight: 400,
                  height: "calc(100vh - 280px)",
                  overflow: "auto",
                  paddingRight: space.xs,
                  borderRight: `1px solid ${neutral[200]}`,
                }}
              >
                {/* 工具条：文档数 + 收起按钮（sticky 保证滚动时仍可收起） */}
                <div
                  style={{
                    position: "sticky",
                    top: 0,
                    zIndex: 2,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: space.sm,
                    paddingBottom: space.xs,
                    backgroundColor: neutral[100],
                    flexShrink: 0,
                  }}
                >
                  <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
                    {isPending ? "加载中…" : `${items.length} 篇文档`}
                  </span>
                  <button
                    type="button"
                    data-testid="docs-tree-toggle"
                    data-collapsed="false"
                    onClick={toggleTreeCollapsed}
                    title="收起文档列表，给正文更多空间"
                    aria-label="收起文档列表"
                    aria-expanded={true}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: space.xs,
                      padding: `2px ${space.sm}px`,
                      borderRadius: radius.sm,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: neutral[600],
                      fontSize: fontSize.xs,
                      cursor: "pointer",
                      fontFamily: fontFamily.body,
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span aria-hidden style={{ lineHeight: 1 }}>◂</span>收起
                  </button>
                </div>
              {isPending ? (
                <div data-testid="docs-loading" style={{ fontSize: fontSize.md, color: neutral[500], padding: `${space.xl}px 0` }}>
                  加载中…
                </div>
              ) : isError ? (
                <div
                  data-testid="docs-error"
                  role="alert"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: space.md,
                    padding: `${space.xxl}px`,
                    textAlign: "center",
                  }}
                >
                  <div style={{ fontSize: fontSize.md, color: "var(--color-danger-text)" }}>
                    {isApiError(error) ? error.message : "加载文档失败"}
                  </div>
                  <button
                    type="button"
                    data-testid="docs-retry"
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
              ) : tasks.length === 0 ? (
                <EmptyState
                  title="暂无任务"
                  description="该团队下还没有任务，创建任务后即可产出文档"
                  icon={<Icon name="file-text" size={24} strokeWidth={1.5} />}
                  action={
                    teamId ? (
                      <Link
                        href={`/tasks/new?teamId=${encodeURIComponent(teamId)}`}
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
                        去创建任务
                      </Link>
                    ) : undefined
                  }
                />
              ) : items.length === 0 ? (
                <EmptyState
                  title="暂无产出物"
                  description="当前筛选条件下没有文档，调整筛选或等待 Agent 产出"
                  icon={<Icon name="inbox" size={24} strokeWidth={1.5} />}
                />
              ) : (
                items.map((item) => {
                  const slug = slugOf(item);
                  return (
                    <DocTreeRow
                      key={item.id}
                      item={item}
                      docSlug={slug}
                      active={selected?.id === item.id}
                      onSelect={() => handleSelect(slug)}
                      onDeleted={handleDeleted}
                    />
                  );
                })
              )}
              </div>
            )}

            {/* 拖拽分隔条：调文档树宽度（收起态不渲染，避免误拖） */}
            {!treeCollapsed && (
              <ResizeHandle
                label="调整文档列表宽度"
                onResizeStart={docsTree.onResizeStart}
              />
            )}

            {/* 内容查看：选中文档 → 版本查看器；未选 → 空态；未知 doc → 空态（不抛错） */}
            {/* 高度不再写死 calc(100vh - 280px)：那个常量是按旧头部高度算的，
                头部一变矮就全剩在底部（用户反馈"下面空了很多"）。改为弹性填充。 */}
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", minHeight: 0 }}>
              {isPending || isError ? null : docMissing ? (
                <div data-testid="docs-doc-missing">
                  <EmptyState
                    title="未找到文档"
                    description={`链接中的文档标识「${docSlug}」在当前筛选中不存在，可能已被删除或筛选条件已变化`}
                    icon={<Icon name="inbox" size={24} strokeWidth={1.5} />}
                  />
                </div>
              ) : !selected ? (
                <div data-testid="docs-viewer-empty">
                  <EmptyState
                    title="选择一篇文档"
                    description="从左侧文档树选择一篇文档查看内容与版本历史"
                    icon={<Icon name="file-text" size={24} strokeWidth={1.5} />}
                  />
                </div>
              ) : (
                <VersionViewer
                  key={selected.id}
                  artifactId={selected.id}
                  type={selected.type}
                  title={selected.title}
                  onClose={handleCloseViewer}
                />
              )}
            </div>
          </div>
          </>
          ) : (
            <div style={{ display: "flex", minHeight: 0, flex: 1, flexDirection: "column", overflow: "hidden", border: `1px solid ${neutral[200]}`, borderRadius: radius.lg, backgroundColor: "var(--color-surface)" }}>
              {taskKey !== "all" ? (
                <PrototypePanel key={`${taskKey}:${protoParam ?? ""}`} taskId={taskKey} initialProtoId={protoParam ?? undefined} />
              ) : (
                <PrototypePanel key={`team:${teamId}:${protoParam ?? ""}`} teamId={teamId ?? undefined} tasks={tasks} initialProtoId={protoParam ?? undefined} />
              )}
            </div>
          )}
        </>
      )}
    </PageWindow>
  );
}
