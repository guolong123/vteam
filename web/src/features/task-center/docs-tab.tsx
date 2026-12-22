"use client";

/**
 * 任务中心 · 文档 Tab
 * =============================================================
 * 跨团队产出物总览：
 * - 汇总可见团队的文档数 / 原型数 / 最近更新（GET /teams → 各团队
 *   GET /teams/:id/artifacts + GET /teams/:id/prototypes，无权限团队跳过并提示）。
 * - 团队卡片直接跳转完整文档站（/docs?teamId=…，保留文档树 / 预览 / 原型）。
 * - 「最近产出物」聚合各团队最新产物，点击直达对应文档深链。
 */
import { useMemo, type CSSProperties } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { teamsApi, type TeamDto } from "@/src/api/teams";
import { readableErrorMessage } from "@/lib/errors";
import { EmptyState, MetricCard, QueryErrorState, Skeleton } from "@/src/components/ui";
import { Icon } from "@/src/components/ui/icon";
import { docIdFor } from "@/src/lib/artifact-slug";
import { useRealtimeEvents } from "@/hooks/use-realtime";
import { formatDateTime } from "@/lib/datetime-format";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
} from "@/src/theme/tokens";
import { listCardStyle, primaryLinkStyle } from "./shared";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

type ArtifactType = "text" | "doc" | "file";

interface TeamArtifactItem {
  id: string;
  taskId: string;
  taskName: string | null;
  type: ArtifactType;
  title: string;
  category: string | null;
  currentVersion: number;
  acceptedFlag: boolean;
  createdAt: string;
  updatedAt: string;
}

interface TeamArtifactsResponse {
  items: TeamArtifactItem[];
  total: number;
  page: number;
  pageSize: number;
}

interface TeamDocsSummary {
  team: TeamDto;
  artifacts: TeamArtifactItem[];
  artifactTotal: number;
  protoCount: number;
  latestUpdatedAt: string | null;
  /** 已按最新排序的最近产出物（含文档站深链 slug）。 */
  recent: Array<{ artifact: TeamArtifactItem; slug: string }>;
}

interface AggregatedDocs {
  teams: TeamDocsSummary[];
  failedTeams: string[];
}

const ARTIFACT_TYPE_META: Record<
  ArtifactType,
  { label: string; color: string; bg: string; border: string }
> = {
  text: {
    label: "结论文本",
    color: "#7C3AED",
    bg: "rgba(124,58,237,0.10)",
    border: "rgba(124,58,237,0.22)",
  },
  doc: {
    label: "文档",
    color: "var(--color-accent-text)",
    bg: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
    border: "color-mix(in srgb, var(--color-primary) 22%, transparent)",
  },
  file: {
    label: "文件",
    color: "var(--color-success-text)",
    bg: "rgba(16,185,129,0.10)",
    border: "rgba(16,185,129,0.28)",
  },
};

function typeMetaOf(type: string) {
  return (
    ARTIFACT_TYPE_META[type as ArtifactType] ?? ARTIFACT_TYPE_META.doc
  );
}

/** 紧凑时间（MM-DD HH:mm）：团队卡片头部元信息空间有限，避免完整年份折行。 */
function formatShortTime(ts: string): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function TaskCenterDocsTab() {
  const teamsQuery = useQuery({
    queryKey: ["teams", "task-center-docs"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
  });
  const teams: TeamDto[] = useMemo(
    () => teamsQuery.data?.items ?? [],
    [teamsQuery.data],
  );
  const teamKey = teams.map((t) => t.id).join(",");

  const docsQuery = useQuery({
    queryKey: ["artifacts", "task-center-docs", teamKey],
    queryFn: async (): Promise<AggregatedDocs> => {
      const settled = await Promise.allSettled(
        teams.map(async (team) => {
          const [artifactsRes, protosRes] = await Promise.all([
            api.get<TeamArtifactsResponse>(`/teams/${team.id}/artifacts`, {
              query: { page: 1, pageSize: 100 },
            }),
            api.get<{ items: unknown[] }>(`/teams/${team.id}/prototypes`),
          ]);
          const artifacts = artifactsRes.items ?? [];
          const slugBases = artifacts.map((a) => ({ id: a.id, title: a.title }));
          const sorted = [...artifacts].sort(
            (a, b) =>
              new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
          );
          const latestUpdatedAt = sorted[0]?.updatedAt ?? null;
          const protoCount = Array.isArray(protosRes.items)
            ? protosRes.items.length
            : 0;
          const summary: TeamDocsSummary = {
            team,
            artifacts,
            artifactTotal: artifactsRes.total ?? artifacts.length,
            protoCount,
            latestUpdatedAt,
            recent: sorted.slice(0, 2).map((artifact) => ({
              artifact,
              slug: docIdFor(artifact.title, artifact.id, slugBases),
            })),
          };
          return summary;
        }),
      );
      const ok: TeamDocsSummary[] = [];
      const failedTeams: string[] = [];
      settled.forEach((result, index) => {
        if (result.status === "fulfilled") ok.push(result.value);
        else failedTeams.push(teams[index].name);
      });
      // 最近有更新的团队排前面
      ok.sort((a, b) => {
        const ta = a.latestUpdatedAt ? new Date(a.latestUpdatedAt).getTime() : 0;
        const tb = b.latestUpdatedAt ? new Date(b.latestUpdatedAt).getTime() : 0;
        return tb - ta;
      });
      return { teams: ok, failedTeams };
    },
    enabled: teams.length > 0,
  });

  useRealtimeEvents({
    onArtifactSubmitted: () => {
      void docsQuery.refetch();
    },
  });

  const summaries = useMemo(
    () => docsQuery.data?.teams ?? [],
    [docsQuery.data],
  );
  const failedTeams = docsQuery.data?.failedTeams ?? [];
  const docsLoading = teamsQuery.isPending || (teams.length > 0 && docsQuery.isPending);

  const totals = useMemo(() => {
    let artifacts = 0;
    let protos = 0;
    let pendingAccept = 0;
    for (const s of summaries) {
      artifacts += s.artifactTotal;
      protos += s.protoCount;
      pendingAccept += s.artifacts.filter((a) => !a.acceptedFlag).length;
    }
    return { teams: summaries.length, artifacts, protos, pendingAccept };
  }, [summaries]);

  const recentArtifacts = useMemo(() => {
    const items: Array<{
      team: TeamDto;
      artifact: TeamArtifactItem;
      slug: string;
    }> = [];
    for (const s of summaries) {
      for (const a of s.artifacts) {
        const slug = docIdFor(
          a.title,
          a.id,
          s.artifacts.map((x) => ({ id: x.id, title: x.title })),
        );
        items.push({ team: s.team, artifact: a, slug });
      }
    }
    items.sort(
      (a, b) =>
        new Date(b.artifact.updatedAt).getTime() -
        new Date(a.artifact.updatedAt).getTime(),
    );
    return items.slice(0, 6);
  }, [summaries]);

  const retryAll = () => {
    void teamsQuery.refetch();
    if (teams.length > 0) void docsQuery.refetch();
  };

  return (
    <div
      data-testid="task-center-docs"
      style={{ display: "flex", flexDirection: "column", gap: space.lg, ...baseFont }}
    >
      {/* 汇总指标（统一走 MetricCard 规格） */}
      <div
        className="task-center-metrics"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
          gap: space.md,
        }}
      >
        <MetricCard
          label="可查看团队"
          value={docsLoading ? <Skeleton width={36} height={22} radius={6} /> : totals.teams}
          hint="已汇总团队"
        />
        <MetricCard
          label="产出物"
          value={docsLoading ? <Skeleton width={36} height={22} radius={6} /> : totals.artifacts}
          hint="文档 / 结论 / 文件"
          valueColor="var(--color-primary)"
          dotColor="var(--color-primary)"
        />
        <MetricCard
          label="原型"
          value={docsLoading ? <Skeleton width={36} height={22} radius={6} /> : totals.protos}
          hint="可交互原型"
          valueColor="#7C3AED"
          dotColor="#7C3AED"
        />
        <MetricCard
          label="待验收"
          value={docsLoading ? <Skeleton width={36} height={22} radius={6} /> : totals.pendingAccept}
          hint="尚未验收的产出物"
          valueColor="#D97706"
          dotColor="#D97706"
        />
      </div>

      {failedTeams.length > 0 && (
        <div
          data-testid="task-center-docs-partial-hint"
          style={{ fontSize: fontSize.xs, color: neutral[500] }}
        >
          已汇总你有权限查看的团队；另有 {failedTeams.length} 个团队无权查看（非团队成员）。
        </div>
      )}

      {teamsQuery.isPending ? (
        <div
          data-testid="task-center-docs-loading"
          aria-busy="true"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
            gap: space.md,
          }}
        >
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: space.lg, borderRadius: radius.lg, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <Skeleton width={36} height={36} radius={10} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                  <Skeleton width="56%" height={13} />
                  <Skeleton width="40%" height={10} />
                </div>
              </div>
              <Skeleton width="90%" height={11} />
              <Skeleton width="72%" height={11} />
            </div>
          ))}
        </div>
      ) : teamsQuery.isError ? (
        <QueryErrorState
          testid="task-center-docs-error"
          message={readableErrorMessage(teamsQuery.error, "加载团队列表失败，请重试")}
          onRetry={retryAll}
        />
      ) : teams.length === 0 ? (
        <EmptyState
          title="还没有团队"
          description="团队交付的文档与原型会汇总到这里，先创建或加入一个团队吧。"
          icon={<Icon name="docs" size={26} strokeWidth={1.5} />}
          action={
            <Link href="/teams/new" style={primaryLinkStyle}>
              新建团队
            </Link>
          }
        />
      ) : docsQuery.isPending ? (
        <div
          data-testid="task-center-docs-loading"
          aria-busy="true"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
            gap: space.md,
          }}
        >
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", gap: space.sm, padding: space.lg, borderRadius: radius.lg, border: `1px solid ${neutral[200]}`, backgroundColor: "var(--color-surface)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
                <Skeleton width={36} height={36} radius={10} />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                  <Skeleton width="56%" height={13} />
                  <Skeleton width="40%" height={10} />
                </div>
              </div>
              <Skeleton width="90%" height={11} />
              <Skeleton width="72%" height={11} />
            </div>
          ))}
        </div>
      ) : docsQuery.isError ? (
        <QueryErrorState
          testid="task-center-docs-error"
          message={readableErrorMessage(docsQuery.error, "加载产出物失败，请重试")}
          onRetry={retryAll}
        />
      ) : summaries.length === 0 ? (
        <EmptyState
          testid="task-center-docs-empty"
          title="暂无可查看的文档"
          description="你还不是这些团队的成员，加入团队后即可查看团队文档与原型。"
          icon={<Icon name="docs" size={26} strokeWidth={1.5} />}
        />
      ) : (
        <>
          {/* 团队文档卡片 */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
              gap: space.md,
            }}
          >
            {summaries.map((s) => (
              <div
                key={s.team.id}
                data-testid="task-center-doc-team-card"
                data-team-id={s.team.id}
                style={{
                  ...listCardStyle,
                  display: "flex",
                  flexDirection: "column",
                  gap: space.sm,
                  padding: space.lg,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                  <span
                    aria-hidden
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: radius.md,
                      backgroundImage:
                        "linear-gradient(135deg, var(--color-brand-fill-hover), var(--color-brand-fill))",
                      color: "#FFF",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: fontSize.md,
                      fontWeight: 700,
                      flexShrink: 0,
                    }}
                  >
                    {(s.team.name || "?").slice(0, 1)}
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[900], overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {s.team.name}
                    </div>
                    <div style={{ fontSize: fontSize.xs, color: neutral[500], marginTop: 2 }}>
                      {s.artifactTotal} 篇文档 · {s.protoCount} 个原型
                      {s.latestUpdatedAt ? ` · 更新于 ${formatShortTime(s.latestUpdatedAt)}` : ""}
                    </div>
                  </div>
                </div>
                <div
                  style={{
                    fontSize: fontSize.xs,
                    color: neutral[500],
                    lineHeight: 1.6,
                    minHeight: 32,
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {s.team.description || "暂无团队描述"}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, borderTop: `1px solid ${neutral[100]}`, paddingTop: space.sm }}>
                  {s.recent.length === 0 ? (
                    <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>暂无产出物</span>
                  ) : (
                    s.recent.map(({ artifact }) => {
                      const meta = typeMetaOf(artifact.type);
                      return (
                        <div
                          key={artifact.id}
                          style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}
                        >
                          <span
                            style={{
                              flexShrink: 0,
                              fontSize: 11,
                              fontWeight: 600,
                              color: meta.color,
                              backgroundColor: meta.bg,
                              border: `1px solid ${meta.border}`,
                              borderRadius: radius.pill,
                              padding: "0 6px",
                              lineHeight: "16px",
                            }}
                          >
                            {meta.label}
                          </span>
                          <span
                            style={{
                              fontSize: fontSize.xs,
                              color: neutral[700],
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={artifact.title}
                          >
                            {artifact.title}
                          </span>
                        </div>
                      );
                    })
                  )}
                  <Link
                    href={`/docs?teamId=${encodeURIComponent(s.team.id)}`}
                    style={{
                      marginTop: space.xs,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 4,
                      padding: `5px ${space.md}px`,
                      borderRadius: radius.md,
                      border: `1px solid ${neutral[200]}`,
                      backgroundColor: "var(--color-surface)",
                      color: "var(--color-accent-text)",
                      fontSize: fontSize.xs,
                      fontWeight: 600,
                      textDecoration: "none",
                      fontFamily: fontFamily.body,
                    }}
                  >
                    打开文档站
                    <Icon name="chevron-right" size={12} />
                  </Link>
                </div>
              </div>
            ))}
          </div>

          {/* 最近产出物 */}
          <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
            <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>
              最近产出物
            </div>
            {recentArtifacts.length === 0 ? (
              <EmptyState
                testid="task-center-docs-recent-empty"
                title="还没有产出物"
                description="团队完成任务后会在这里沉淀文档、结论与原型。"
                icon={<Icon name="inbox" size={24} strokeWidth={1.5} />}
                action={
                  <Link href="/tasks/new" style={primaryLinkStyle}>
                    新建任务
                  </Link>
                }
              />
            ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
                  gap: space.sm,
                }}
              >
                {recentArtifacts.map(({ team, artifact, slug }) => {
                  const meta = typeMetaOf(artifact.type);
                  return (
                    <Link
                      key={`${team.id}:${artifact.id}`}
                      data-testid="task-center-doc-recent-item"
                      href={`/docs?teamId=${encodeURIComponent(team.id)}&taskId=${encodeURIComponent(artifact.taskId)}&doc=${encodeURIComponent(slug)}`}
                      style={{
                        ...listCardStyle,
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        textDecoration: "none",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                        <span
                          style={{
                            flexShrink: 0,
                            fontSize: fontSize.xs,
                            fontWeight: 600,
                            color: meta.color,
                            backgroundColor: meta.bg,
                            border: `1px solid ${meta.border}`,
                            borderRadius: radius.pill,
                            padding: "1px 8px",
                          }}
                        >
                          {meta.label}
                        </span>
                        <span
                          style={{
                            fontSize: fontSize.sm,
                            fontWeight: 600,
                            color: neutral[800],
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={artifact.title}
                        >
                          {artifact.title}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: `${space.xs}px ${space.sm}px`, fontSize: fontSize.xs, color: neutral[500] }}>
                        <span>{team.name}</span>
                        {artifact.taskName && <span>· {artifact.taskName}</span>}
                        <span>· 更新于 {formatDateTime(artifact.updatedAt)}</span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}


