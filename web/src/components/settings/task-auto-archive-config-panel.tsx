"use client";

/**
 * 任务自动归档的平台配置面板（/system/settings 的一个分区）。
 *
 * 数据源：GET /platform-configs（仅管理员可读写，AdminGuard）。
 * - TASK_AUTO_ARCHIVE_ENABLED：自动归档开关（bool）
 * - TASK_AUTO_ARCHIVE_AFTER_DAYS：任务验收完成后多少天自动归档（number，>=1）
 *
 * 保存走批量端点 PATCH /platform-configs（单事务，任一非法整体回滚）。
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  platformConfigApi,
  TASK_AUTO_ARCHIVE_KEYS,
  type PlatformConfigDto,
} from "@/src/api/platform-config";
import { fontSize, fontFamily, neutral, space, radius } from "@/src/theme/tokens";

const QUERY_KEY = ["platform-configs"];

export function TaskAutoArchiveConfigPanel() {
  const queryClient = useQueryClient();
  const query = useQuery<PlatformConfigDto[]>({
    queryKey: QUERY_KEY,
    queryFn: () => platformConfigApi.list(),
  });

  const [enabled, setEnabled] = useState(false);
  const [days, setDays] = useState("7");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!query.data) return;
    const byKey = new Map(query.data.map((c) => [c.key, c.value]));
    setEnabled(byKey.get(TASK_AUTO_ARCHIVE_KEYS.enabled) === "true");
    setDays(byKey.get(TASK_AUTO_ARCHIVE_KEYS.afterDays) ?? "7");
  }, [query.data]);

  const saveMutation = useMutation({
    mutationFn: (configs: Record<string, string>) =>
      platformConfigApi.updateMany(configs),
    onSuccess: async () => {
      setError(null);
      setNotice("已保存");
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    },
    onError: (err: unknown) => {
      setNotice(null);
      setError(err instanceof Error ? err.message : "保存失败");
    },
  });

  const handleSave = () => {
    setNotice(null);
    setError(null);
    const rawDays = days.trim();
    if (!/^\d+$/.test(rawDays) || Number(rawDays) < 1) {
      setError("「归档时间」需要填写不小于 1 的整数天数");
      return;
    }
    saveMutation.mutate({
      [TASK_AUTO_ARCHIVE_KEYS.enabled]: enabled ? "true" : "false",
      [TASK_AUTO_ARCHIVE_KEYS.afterDays]: String(Number(rawDays)),
    });
  };

  return (
    <section
      data-testid="task-auto-archive-config"
      style={{
        padding: space.lg,
        borderRadius: radius.md,
        border: `1px solid ${neutral[200]}`,
        backgroundColor: "var(--color-surface)",
        display: "flex",
        flexDirection: "column",
        gap: space.md,
      }}
    >
      <div>
        <div
          style={{
            fontSize: fontSize.md,
            fontWeight: 600,
            color: neutral[800],
          }}
        >
          任务自动归档
        </div>
        <div
          style={{
            marginTop: 4,
            fontSize: fontSize.xs,
            color: neutral[500],
            lineHeight: 1.6,
          }}
        >
          打开后，已完成（验收通过）的任务从完成时间开始计时，超过设置的归档时间将自动归档。仅管理员可修改，保存后即时生效。
        </div>
      </div>

      {query.isLoading && (
        <div style={{ fontSize: fontSize.sm, color: neutral[500] }}>
          加载中…
        </div>
      )}
      {query.isError && (
        <div style={{ fontSize: fontSize.sm, color: "#dc2626" }}>
          加载失败：
          {query.error instanceof Error
            ? query.error.message
            : "请确认有管理员权限"}
        </div>
      )}

      {query.data && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: space.md,
              padding: `${space.md}px ${space.lg}px`,
              borderRadius: radius.md,
              backgroundColor: neutral[50],
              border: `1px solid ${neutral[100]}`,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: fontSize.sm,
                  fontWeight: 600,
                  color: neutral[800],
                }}
              >
                自动归档开关
              </div>
              <div
                style={{
                  fontSize: fontSize.xs,
                  color: neutral[500],
                  marginTop: 2,
                }}
              >
                {enabled
                  ? "已开启：到期已完成任务将由系统自动归档"
                  : "已关闭：任务需手动归档"}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="任务自动归档开关"
              data-testid="task-auto-archive-enabled"
              onClick={() => setEnabled((v) => !v)}
              style={{
                width: 40,
                height: 22,
                borderRadius: 11,
                backgroundColor: enabled ? "#0D9488" : neutral[300],
                position: "relative",
                cursor: "pointer",
                border: "none",
                padding: 0,
                flexShrink: 0,
                transition: "background-color .15s ease",
              }}
            >
              <span
                aria-hidden
                style={{
                  position: "absolute",
                  top: 2,
                  left: enabled ? 20 : 2,
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  backgroundColor: "#FFF",
                  transition: "left .2s",
                  boxShadow: "0 1px 2px rgba(15,23,42,.18)",
                }}
              />
            </button>
          </div>

          <label
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              maxWidth: 360,
              fontFamily: fontFamily.body,
            }}
          >
            <span
              style={{
                fontSize: fontSize.sm,
                color: neutral[700],
                fontWeight: 500,
              }}
            >
              归档时间（天）
            </span>
            <input
              data-testid="task-auto-archive-days"
              type="number"
              min={1}
              step={1}
              disabled={!enabled}
              value={days}
              onChange={(e) => setDays(e.target.value)}
              style={{
                padding: `${space.sm}px ${space.md}px`,
                borderRadius: radius.sm,
                border: `1px solid ${neutral[200]}`,
                fontFamily: fontFamily.body,
                fontSize: fontSize.sm,
                color: enabled ? neutral[800] : neutral[400],
                backgroundColor: enabled ? "var(--color-surface)" : neutral[100],
                cursor: enabled ? "text" : "not-allowed",
              }}
            />
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              从任务验收完成时间开始计时，超过该天数后自动归档；仅开关打开时生效。
            </span>
          </label>

          <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
            <button
              type="button"
              data-testid="task-auto-archive-save"
              onClick={handleSave}
              disabled={saveMutation.isPending}
              style={{
                padding: `${space.sm}px ${space.lg}px`,
                borderRadius: radius.sm,
                border: "none",
                backgroundColor: saveMutation.isPending
                  ? neutral[300]
                  : "var(--color-primary)",
                color: "#fff",
                cursor: saveMutation.isPending ? "not-allowed" : "pointer",
                fontWeight: 600,
                fontFamily: fontFamily.body,
              }}
            >
              {saveMutation.isPending ? "保存中…" : "保存"}
            </button>
            {notice && (
              <span style={{ fontSize: fontSize.sm, color: "var(--color-primary)" }}>
                {notice}
              </span>
            )}
            {error && (
              <span style={{ fontSize: fontSize.sm, color: "#dc2626" }}>
                {error}
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
