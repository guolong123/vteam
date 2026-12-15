"use client";

/**
 * /system/settings —— 全局设置（聊天流式输出样式 + 页面特效 + 会话压缩平台配置）。
 *
 * 私聊消息渲染保留两套实现：
 * - 原生：现有气泡 + 过程折叠（MsgParts variant="bubble"）
 * - DSH：DSH 风格的流式过程展示（MsgParts variant="dsh"）
 * 这两项偏好存 localStorage（zustand persist），只影响本浏览器。
 *
 * 「会话上下文压缩」是**平台配置**（存服务端 DB，管理员可改，对所有会话生效），
 * 见 SessionCompactConfigPanel。
 */
import { useChatPrefsStore, type ChatStreamStyle } from "@/lib/stores/chat-prefs-store";
import { fontSize, fontFamily, neutral, space, radius } from "@/src/theme/tokens";
import { CanvasUIEffectPicker } from "@/src/components/canvasui/effect-picker";
import { SessionCompactConfigPanel } from "@/src/components/settings/session-compact-config-panel";

const OPTIONS: Array<{
  value: ChatStreamStyle;
  title: string;
  desc: string;
}> = [
  {
    value: "native",
    title: "原生气泡（默认）",
    desc: "消息按气泡展示，思考/工具过程合并为可折叠摘要。",
  },
  {
    value: "dsh",
    title: "DSH 流式样式",
    desc: "私聊按 DSH 风格渲染：过程与正文流式展开，适合观察执行过程。",
  },
];

export default function GlobalSettingsPage() {
  const streamStyle = useChatPrefsStore((s) => s.streamStyle);
  const setStreamStyle = useChatPrefsStore((s) => s.setStreamStyle);

  return (
    <div data-testid="global-settings-root" style={{ padding: space.xl, display: "flex", flexDirection: "column", gap: space.lg, fontFamily: fontFamily.body }}>
      <div>
        <div style={{ fontSize: fontSize.lg, fontWeight: 700, color: neutral[900] }}>全局设置</div>
        <div style={{ marginTop: 4, fontSize: fontSize.xs, color: neutral[500] }}>
          流式样式与页面特效仅影响当前浏览器；会话压缩为平台配置，对所有会话生效。
        </div>
      </div>

      {/* 平台配置（服务端 DB）：会话长期不活跃 → 发消息前主动压缩 */}
      <SessionCompactConfigPanel />

      <section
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
          <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>流式输出样式</div>
          <div style={{ marginTop: 4, fontSize: fontSize.xs, color: neutral[500] }}>
            选择私聊消息的渲染风格，切换后重新打开会话生效。
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: space.sm }}>
          {OPTIONS.map((opt) => {
            const active = streamStyle === opt.value;
            return (
              <label
                key={opt.value}
                data-testid={`stream-style-${opt.value}`}
                style={{
                  display: "flex",
                  gap: space.sm,
                  alignItems: "flex-start",
                  padding: `${space.md}px ${space.lg}px`,
                  borderRadius: radius.md,
                  border: `1px solid ${active ? "var(--color-accent-text)" : neutral[200]}`,
                  backgroundColor: active ? "color-mix(in srgb, var(--color-primary) 6%, transparent)" : "transparent",
                  cursor: "pointer",
                }}
              >
                <input
                  type="radio"
                  name="stream-style"
                  checked={active}
                  onChange={() => setStreamStyle(opt.value)}
                  style={{ marginTop: 3 }}
                />
                <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={{ fontSize: fontSize.sm, fontWeight: 600, color: neutral[800] }}>{opt.title}</span>
                  <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>{opt.desc}</span>
                </span>
              </label>
            );
          })}
        </div>
      </section>

      {/*
        页面特效（CanvasUI）：原先藏在 AppShell 顶栏右上角、且只有演示模式
        （?fx=on / localStorage 开关）才可见 —— 配置项不该由 URL 参数控制。
        用户反馈「挪到全局设置」，故在此常驻展示。
      */}
      <section
        data-testid="global-settings-effects"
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
          <div style={{ fontSize: fontSize.md, fontWeight: 600, color: neutral[800] }}>页面特效</div>
          <div style={{ marginTop: 4, fontSize: fontSize.xs, color: neutral[500] }}>
            在全站内容区叠加视觉效果，仅影响当前浏览器。特效会降低信息密度页面的可读性，
            建议按需开启、用完关闭。
          </div>
        </div>
        <CanvasUIEffectPicker />
      </section>
    </div>
  );
}
