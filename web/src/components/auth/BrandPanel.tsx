"use client";

/**
 * 认证页共享品牌区（登录 / 注册共用，Task 11 原型保真迁移）
 * =========================================================
 * 平台级左品牌区（Logo 占位 + 产品名 + 价值主张）+ 移动端折叠顶栏。
 * 自 web/app/login/page.tsx 提取（ISSUE-011 注册页复用），文案/样式零改动。
 * - 桌面分栏布局：品牌区 33.33% 宽，右表单区由页面自行渲染。
 * - 移动端：品牌区折叠为顶栏（width 100% + row 布局），页面据此渲染单列表单。
 */
import { useEffect, useState, type CSSProperties } from "react";
import {
  neutral,
  space,
  radius,
  fontSize,
  fontFamily,
  roles,
} from "@/src/theme/tokens";
import { ThemeToggle } from "@/src/theme/theme-toggle";
import { Icon, type IconName } from "@/src/components/ui/icon";

/** 桌面端 4 条核心能力（与应用内图标/Card 语言一致的精简卡片，替代长特性清单） */
const CAPABILITIES: { icon: IconName; title: string; desc: string }[] = [
  { icon: "teams", title: "需求即组队", desc: "提交任务，自动组建产品 / 架构 / 开发 / 测试" },
  { icon: "chat", title: "@ 定向响应", desc: "群里 @ 谁，谁才处理，减少无关噪音" },
  { icon: "file-text", title: "产出物沉淀", desc: "文档与原型归档到团队文档站，全程可追溯" },
  { icon: "stats", title: "看板实时流转", desc: "任务状态变更即时同步，协作透明" },
];

/** 页面级渐变背景（跟随主题：浅色白→灰→蓝，深色深灰→墨蓝） */
export const pageBg =
  "linear-gradient(160deg, var(--color-surface) 0%, var(--color-bg) 50%, var(--color-bg) 100%)";

/** 品牌区渐变（跟随主题） */
const brandBg =
  "linear-gradient(160deg, var(--color-surface) 0%, var(--color-bg) 55%, var(--color-bg) 100%)";

/** 品牌区文字/边框（跟随主题，浅底深字→深底浅字） */
const brandOnDark = {
  glow: "radial-gradient(70% 55% at 15% 85%, color-mix(in srgb, var(--color-primary) 10%, transparent), transparent 70%)",
  text: "var(--color-neutral-900)",
  textStrong: "var(--color-neutral-800)",
  textSub: "var(--color-neutral-500)",
  textMuted: "var(--color-neutral-500)",
  textList: "var(--color-neutral-600)",
  border: "var(--color-neutral-200)",
  accent: "var(--color-primary)",
} as const;

/** 移动端检测：< breakpoint 视为 mobile（品牌区折叠为顶栏） */
export function useIsMobile(breakpoint = 768) {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint}px)`);
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [breakpoint]);
  return isMobile;
}

export function BrandPanel({ compact }: { compact: boolean }) {
  return (
    <div
      style={{
        position: "relative",
        flexShrink: 0,
        display: "flex",
        justifyContent: "space-between",
        background: `${brandOnDark.glow}, ${brandBg}`,
        color: brandOnDark.text,
        ...(compact
          ? {
              width: "100%",
              padding: `${space.md}px ${space.lg}px`,
              flexDirection: "row",
              alignItems: "center",
              borderBottom: `1px solid ${brandOnDark.border}`,
            }
          : {
              width: "33.33%",
              padding: `${space.xxl}px ${space.xl}px`,
              flexDirection: "column",
              justifyContent: "space-between",
              gap: space.xl * 2,
              borderRight: `1px solid ${brandOnDark.border}`,
            }),
      }}
    >
      {/* 头部：Logo + 产品名 + 主题切换（根布局内流式排布，避免绝对定位遮挡标题） */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space.md,
          width: "100%",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: space.md }}>
            <span
            aria-hidden
            style={{
              width: compact ? 34 : 40,
              height: compact ? 34 : 40,
              borderRadius: radius.md,
              backgroundColor: "var(--color-primary)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#FFFFFF",
              fontWeight: 700,
              fontSize: compact ? fontSize.lg : fontSize.xl,
              boxShadow: "0 8px 24px color-mix(in srgb, var(--color-primary) 35%, transparent)",
            }}
          >
            A
          </span>
          <div style={{ lineHeight: 1.2 }}>
            <div
              style={{
                fontSize: compact ? fontSize.lg : fontSize.xxl,
                fontWeight: 700,
                color: brandOnDark.text,
                fontFamily: fontFamily.display,
                whiteSpace: "nowrap",
              }}
            >
              Agent 协作平台
            </div>
            {!compact && (
              <div
                style={{
                  fontSize: fontSize.xs,
                  color: brandOnDark.textSub,
                  marginTop: space.xs,
                }}
              >
                让 AI 智能体像真实团队一样协同工作
              </div>
            )}
          </div>
        </div>
        <div style={{ marginLeft: "auto", flexShrink: 0 }}>
          <ThemeToggle />
        </div>
      </div>

      {/* 桌面端价值主张区：一句话主张 + 四张紧凑能力卡（对齐应用内 Card/Icon 语言） */}
      {!compact && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: space.xl,
          }}
        >
          <div>
            <div
              style={{
                fontFamily: fontFamily.display,
                fontSize: 26,
                fontWeight: 700,
                lineHeight: 1.35,
                letterSpacing: "-.015em",
                color: brandOnDark.text,
              }}
            >
              组建虚拟 AI 团队，
              <br />
              从需求到交付全流程协作。
            </div>
            <p
              style={{
                marginTop: space.md,
                fontSize: fontSize.md,
                lineHeight: 1.7,
                color: brandOnDark.textSub,
                maxWidth: 420,
              }}
            >
              提交一个任务，平台按需组建产品、架构、开发、测试四位虚拟成员，协作过程与产出全程可追溯。
            </p>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: space.sm,
            }}
          >
            {CAPABILITIES.map((cap) => (
              <div
                key={cap.title}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: space.sm,
                  padding: `${space.md}px`,
                  borderRadius: radius.md,
                  border: `1px solid color-mix(in srgb, ${brandOnDark.border} 85%, transparent)`,
                  backgroundColor: "color-mix(in srgb, var(--color-surface) 72%, transparent)",
                }}
              >
                <span
                  aria-hidden
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: radius.sm,
                    backgroundColor: "var(--color-accent-soft)",
                    color: brandOnDark.accent,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <Icon name={cap.icon} size={15} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: fontSize.sm,
                      fontWeight: 600,
                      color: brandOnDark.text,
                      lineHeight: 1.4,
                    }}
                  >
                    {cap.title}
                  </div>
                  <div
                    style={{
                      marginTop: 2,
                      fontSize: fontSize.xs,
                      color: brandOnDark.textSub,
                      lineHeight: 1.5,
                    }}
                  >
                    {cap.desc}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 桌面端底部四角色点缀（沉底） */}
      {!compact && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: space.sm,
            fontSize: fontSize.xs,
            color: brandOnDark.textMuted,
            marginTop: "auto",
          }}
        >
          <span>团队角色</span>
          {([
            roles.product.color,
            roles.architect.color,
            roles.developer.color,
            roles.tester.color,
          ] as const).map((c) => (
            <span
              key={c}
              aria-hidden
              style={{ width: 8, height: 8, borderRadius: "50%", backgroundColor: c }}
            />
          ))}
          <span>产品 / 架构 / 开发 / 测试</span>
        </div>
      )}
    </div>
  );
}

/** 认证页白色表单卡片容器样式（登录/注册共用，浅色背景下细腻阴影浮现） */
export const authCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: 400,
  padding: `${space.xxl}px ${space.xl}px`,
  borderRadius: radius.lg,
  backgroundColor: "var(--color-surface)",
  boxShadow:
    "0 8px 40px rgba(15,23,42,.08), 0 2px 8px rgba(15,23,42,.05)",
  display: "flex",
  justifyContent: "center",
};

/** 认证表单输入框基础样式（登录/注册共用） */
export const authInputStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  height: 42,
  padding: "0 14px",
  borderRadius: radius.md,
  fontSize: fontSize.md,
  fontFamily: fontFamily.body,
};

/** 认证主按钮样式（登录/注册共用：品牌蓝 + 投影） */
export const authSubmitStyle: CSSProperties = {
  width: "100%",
  height: 44,
  padding: "0 16px",
  borderRadius: radius.md,
  border: "1px solid transparent",
  backgroundColor: "var(--color-primary)",
  color: "#FFFFFF",
  fontSize: fontSize.lg,
  fontWeight: 600,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  boxShadow: "0 6px 16px color-mix(in srgb, var(--color-primary) 30%, transparent)",
  fontFamily: fontFamily.body,
};

/** 认证字段标签样式（登录/注册共用） */
export const authLabelStyle: CSSProperties = {
  fontSize: fontSize.sm,
  fontWeight: 500,
  color: neutral[600],
};
