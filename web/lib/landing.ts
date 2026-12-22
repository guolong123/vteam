/**
 * 落地页分流
 * =============================================
 * 登录成功后 / 直接进站时「第一眼落在哪」，由本文件**单点决定**。
 *
 * 规则：
 * - 平台管理员 → `/tasks`（任务中心：任务 / Issue / 文档一屏总览，带首次使用引导）
 * - 普通成员 → `/teams`（团队工作台）
 *
 * 为什么管理员也进任务中心而不是 `/stats`：
 * 空库/新用户第一眼看到统计看板只会是 0 值空页；任务中心既覆盖日常协作入口，
 * 又能通过顶部引导把「准备环境 → 组队 → 发起任务」串起来。统计看板仍保留在
 * 导航「运维」组中随时可看。
 *
 * 为什么单独成文件而不是写在 `app/page.tsx` 里：
 * Next.js 的 page 文件只允许导出 `default` 与少数保留字段，导出辅助函数会触发
 * 「OmitWithTag ... does not satisfy the constraint」的类型错误（实测）。
 */
import { isPlatformAdmin } from "@/lib/permissions";

/** 管理员落地页：任务中心。 */
export const LANDING_ADMIN = "/tasks";

/** 普通成员落地页：团队工作台。 */
export const LANDING_MEMBER = "/teams";

/**
 * 按用户权限解析落地页。
 * @param user 登录响应里的 AuthUserView（`permissions` 为未知形状的权限 JSON）
 */
export function resolveLandingPath(
  user: { permissions?: unknown } | null | undefined,
): string {
  return isPlatformAdmin(user?.permissions) ? LANDING_ADMIN : LANDING_MEMBER;
}
