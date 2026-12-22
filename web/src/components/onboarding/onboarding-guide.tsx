"use client";

/**
 * OnboardingGuide：首次使用三步引导（任务中心顶部）
 * =============================================================
 * - 只在本地未点过「不再提示」时展示（localStorage 记忆）；
 * - 用实时状态给三步做进度提示：Worker 在线数、已有团队数；
 * - 所有颜色走 CSS 变量，浅色 / 深色主题一致。
 */
import { useEffect, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { teamsApi } from "@/src/api/teams";
import { useAuthStore } from "@/lib/stores/authStore";
import { Icon, type IconName } from "@/src/components/ui/icon";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };
const STORAGE_KEY = "vteam_onboarding_dismissed_v1";

export function OnboardingGuide() {
  const user = useAuthStore((s) => s.user);
  const [ready, setReady] = useState(false);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    setDismissed(window.localStorage.getItem(STORAGE_KEY) === "1");
    setReady(true);
  }, []);

  const active = ready && !dismissed && !!user?.id;
  const teamsQuery = useQuery({
    queryKey: ["teams", "onboarding"],
    queryFn: () => teamsApi.list({ page: 1, pageSize: 100 }),
    enabled: active,
    staleTime: 30_000,
  });
  const workersQuery = useQuery({
    queryKey: ["workers", "onboarding"],
    queryFn: () =>
      api.get<Array<{ id: string; status: string }>>("/workers"),
    enabled: active,
    retry: false,
    staleTime: 30_000,
  });

  if (!ready || dismissed) return null;

  const teamsCount = teamsQuery.data?.total ?? teamsQuery.data?.items?.length ?? 0;
  const workers = workersQuery.data ?? [];
  const onlineWorkers = workers.filter((w) => w.status !== "offline").length;
  const workerBadge = workersQuery.isError
    ? "待检查运行环境"
    : workersQuery.isPending
      ? "检查中…"
      : `在线 Worker ${onlineWorkers}/${workers.length}`;
  const teamBadge = teamsQuery.isPending
    ? "检查中…"
    : teamsCount > 0
      ? `已有 ${teamsCount} 个团队`
      : "还没有团队";

  const steps: Array<{
    n: string;
    title: string;
    desc: string;
    badge: string;
    href: string;
    cta: string;
    icon: IconName;
  }> = [
    {
      n: "1",
      title: "准备运行环境",
      desc: "确认 Worker 节点在线，如有需要到模型管理配置模型凭据。",
      badge: workerBadge,
      href: "/workers",
      cta: "查看 Worker",
      icon: "workers",
    },
    {
      n: "2",
      title: "组建虚拟团队",
      desc: "选择岗位与成员，设置主 Agent 与会话复用策略；也可以通过邀请链接加入已有团队。",
      badge: teamBadge,
      href: "/teams",
      cta: "前往团队与成员",
      icon: "teams",
    },
    {
      n: "3",
      title: "创建任务并验收",
      desc: "在任务中心发起任务，在团队会话中协作，验收产出物并跟踪 Issue。",
      badge: "任务 · Issue · 文档统一管理",
      href: "/tasks/new",
      cta: "新建任务",
      icon: "tasks",
    },
  ];

  return (
    <section
      data-testid="onboarding-guide"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: space.md,
        padding: space.lg,
        borderRadius: radius.lg,
        backgroundColor: "var(--color-surface)",
        border: `1px solid ${neutral[200]}`,
        boxShadow: shadow.sm,
        ...baseFont,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: space.md }}>
        <div>
          <div style={{ fontSize: fontSize.lg, fontWeight: 700, color: neutral[900] }}>
            开始使用 vteam
          </div>
          <div style={{ marginTop: 2, fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
            3 步入正轨：准备环境 → 组建团队 → 创建并验收任务
          </div>
        </div>
        <button
          type="button"
          data-testid="onboarding-dismiss"
          onClick={() => {
            window.localStorage.setItem(STORAGE_KEY, "1");
            setDismissed(true);
          }}
          style={{
            flexShrink: 0,
            padding: "4px 10px",
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[500],
            fontSize: fontSize.xs,
            cursor: "pointer",
            fontFamily: fontFamily.body,
          }}
        >
          不再提示
        </button>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))",
          gap: space.md,
        }}
      >
        {steps.map((step) => (
          <div
            key={step.n}
            data-testid={`onboarding-step-${step.n}`}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: space.sm,
              padding: space.md,
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: neutral[50],
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: space.sm }}>
              <span
                aria-hidden
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: "50%",
                  backgroundColor: "color-mix(in srgb, var(--color-primary) 12%, transparent)",
                  color: "var(--color-accent-text)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: fontSize.xs,
                  fontWeight: 700,
                  flexShrink: 0,
                }}
              >
                {step.n}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: fontSize.md, fontWeight: 600, color: neutral[900] }}>
                <Icon name={step.icon} size={14} />
                {step.title}
              </span>
            </div>
            <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6, flex: 1 }}>
              {step.desc}
            </div>
            <div style={{ fontSize: fontSize.xs, color: "var(--color-accent-text)", fontWeight: 500 }}>
              {step.badge}
            </div>
            <Link
              href={step.href}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                padding: `6px ${space.md}px`,
                borderRadius: radius.md,
                border: `1px solid ${neutral[200]}`,
                backgroundColor: "var(--color-surface)",
                color: neutral[700],
                fontSize: fontSize.xs,
                fontWeight: 600,
                textDecoration: "none",
                fontFamily: fontFamily.body,
              }}
            >
              {step.cta}
              <Icon name="chevron-right" size={12} />
            </Link>
          </div>
        ))}
      </div>
    </section>
  );
}
