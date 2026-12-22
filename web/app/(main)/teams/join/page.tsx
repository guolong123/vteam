"use client";

/**
 * 加入团队落地页（/teams/join?token=…）
 * - 未登录时由 AppShell 守卫带到 /login?next=…，登录后自动回到本页完成加入；
 * - 自动调用 POST /teams/join，展示成功 / 已是成员 / 无效链接三种结果；
 * - 成功后可直接进入团队会话。
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { teamsApi, type JoinTeamResultDto } from "@/src/api/teams";
import { isApiError } from "@/lib/errors";
import { Icon } from "@/src/components/ui/icon";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  shadow,
} from "@/src/theme/tokens";

const baseFont: CSSProperties = { fontFamily: fontFamily.body };

export default function TeamJoinPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [token, setToken] = useState<string | null>(null);
  const [result, setResult] = useState<JoinTeamResultDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const startedRef = useRef(false);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("token") ?? "";
    setToken(t);
    if (!t) {
      setError("缺少邀请码（token），请确认邀请链接完整");
      setLoading(false);
      return;
    }
    if (startedRef.current) return;
    startedRef.current = true;
    setLoading(true);
    teamsApi
      .joinByInvite(t)
      .then((res) => {
        setResult(res);
        queryClient.invalidateQueries({ queryKey: ["teams"] });
      })
      .catch((err) => {
        setError(
          isApiError(err) ? err.message : "加入团队失败，请稍后重试",
        );
      })
      .finally(() => setLoading(false));
  }, [queryClient]);

  const primaryLink: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: `7px ${space.lg}px`,
    borderRadius: radius.md,
    backgroundColor: "var(--color-primary)",
    color: "#FFF",
    fontSize: fontSize.sm,
    fontWeight: 600,
    textDecoration: "none",
    fontFamily: fontFamily.body,
  };
  const ghostLink: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: `7px ${space.lg}px`,
    borderRadius: radius.md,
    border: `1px solid ${neutral[200]}`,
    backgroundColor: "var(--color-surface)",
    color: neutral[600],
    fontSize: fontSize.sm,
    fontWeight: 600,
    textDecoration: "none",
    fontFamily: fontFamily.body,
  };

  return (
    <div
      data-testid="team-join-root"
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: space.xl,
        backgroundColor: "var(--color-bg)",
        ...baseFont,
      }}
    >
      <div
        style={{
          width: 460,
          maxWidth: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: space.md,
          padding: `${space.xxl}px ${space.xl}px`,
          borderRadius: radius.lg,
          backgroundColor: "var(--color-surface)",
          border: `1px solid ${neutral[200]}`,
          boxShadow: shadow.lg,
          textAlign: "center",
        }}
      >
        {loading ? (
          <>
            <div
              aria-hidden
              style={{
                width: 48,
                height: 48,
                borderRadius: "50%",
                backgroundColor: "color-mix(in srgb, var(--color-primary) 10%, transparent)",
                color: "var(--color-accent-text)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="teams" size={24} strokeWidth={1.6} />
            </div>
            <div data-testid="team-join-loading" style={{ fontSize: fontSize.lg, fontWeight: 600, color: neutral[900] }}>
              正在加入团队…
            </div>
            <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>正在验证邀请链接，请稍候</div>
          </>
        ) : result ? (
          <>
            <div
              aria-hidden
              style={{
                width: 48,
                height: 48,
                borderRadius: "50%",
                backgroundColor: "rgba(16,185,129,0.12)",
                color: "#059669",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 22,
                fontWeight: 700,
              }}
            >
              ✓
            </div>
            <div data-testid="team-join-success" style={{ fontSize: fontSize.lg, fontWeight: 700, color: neutral[900] }}>
              {result.alreadyMember ? "你已经是团队成员" : "已加入团队"}
            </div>
            <div style={{ fontSize: fontSize.sm, color: neutral[500], lineHeight: 1.6 }}>
              团队「{result.teamName || result.teamId}」已出现在你的团队列表中，现在可以查看团队会话、任务与文档。
            </div>
            <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap", justifyContent: "center", marginTop: space.sm }}>
              <Link
                href={`/teams/${encodeURIComponent(result.teamId)}/session`}
                data-testid="team-join-enter-session"
                style={primaryLink}
              >
                进入团队会话
              </Link>
              <Link href={`/teams/${encodeURIComponent(result.teamId)}`} style={ghostLink}>
                查看团队详情
              </Link>
            </div>
          </>
        ) : (
          <>
            <div
              aria-hidden
              style={{
                width: 48,
                height: 48,
                borderRadius: "50%",
                backgroundColor: "var(--color-danger-soft)",
                color: "var(--color-danger-text)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 22,
                fontWeight: 700,
              }}
            >
              !
            </div>
            <div data-testid="team-join-error" role="alert" style={{ fontSize: fontSize.lg, fontWeight: 700, color: neutral[900] }}>
              无法加入团队
            </div>
            <div style={{ fontSize: fontSize.sm, color: "var(--color-danger-text)", lineHeight: 1.6 }}>
              {error || "邀请链接无效或已过期"}
            </div>
            <div style={{ fontSize: fontSize.xs, color: neutral[500], lineHeight: 1.6 }}>
              {token ? "请向团队管理员重新获取邀请链接。" : "请通过完整的邀请链接访问本页面。"}
            </div>
            <div style={{ display: "flex", gap: space.sm, flexWrap: "wrap", justifyContent: "center", marginTop: space.sm }}>
              <button
                type="button"
                onClick={() => router.push("/teams")}
                style={{ ...primaryLink, border: "none", cursor: "pointer" }}
              >
                返回团队列表
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
