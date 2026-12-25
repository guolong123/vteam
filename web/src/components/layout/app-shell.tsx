"use client";

/**
 * AppShell：全局应用外壳（client 组合层）
 * =============================================
 * 组合 NavTopBar（顶栏）+ NavDock（左缘 Dock 悬浮导航）+ CmdKPanel（命令面板）：
 * - 顶栏常驻，内容区左缘留白避开 Dock（RAIL_W + 24）
 * - Dock 高亮跟随当前路由（pathname 首段 ↔ NAV_ITEMS.key）
 * - Cmd+K / Ctrl+K 快捷键与顶栏触发框唤起命令面板（useState 受控）
 * - 命令面板「导航」组选择 → 路由跳转；Esc / 遮罩 / ✕ 关闭
 * - 登录守卫：未登录（authStore.token 为空）跳转 /login
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useAuthStore, type User } from "@/lib/stores/authStore";
import { neutral, radius, fontSize, fontFamily } from "@/src/theme/tokens";
import { NavDock, NavTopBar, CmdKPanel, NAV_ITEMS, DEFAULT_CMDK_ITEMS } from "./index";
import type { BreadcrumbItem, CmdKItem } from "./index";
import { NotificationBell } from "./notification-bell";
import { canManageCurrentSpace, hasPermission, isPlatformAdmin } from "@/lib/permissions";
import { ThemeToggle } from "@/src/theme/theme-toggle";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { useIsMobile } from "@/src/components/auth/BrandPanel";

const baseFont = { fontFamily: fontFamily.body } as const;

/** Dock 收起宽度（对齐 nav-dock.tsx RAIL_W） */
const RAIL_W = 56;
/** 内容区左缘留白：Dock 宽度 + 呼吸间距（对齐 nav-rail / nav-hybrid 原型） */
const CONTENT_LEFT_PAD = RAIL_W + 24;

/** 导航 key → 路由路径（与 NAV_ITEMS 对齐，团队为登录后默认工作台） */
const KEY_TO_PATH: Record<string, string> = {
  teams: "/teams",
  tasks: "/tasks",
  chat: "/chat",
  notifications: "/notifications",
  agents: "/agents",
  workers: "/workers",
  monitor: "/monitor",
  models: "/models",
  "git-repos": "/git-repos",
  skills: "/skills",
  plugins: "/plugins",
  integrations: "/integrations",
  stats: "/stats",
  workspaces: "/workspaces",
  system: "/system",
};

/** 路由路径 → 导航 key（pathname 首段） */
function pathToKey(pathname: string): string {
  const seg = pathname.split("/")[1] ?? "";
  return KEY_LOOKUP[seg] ?? "";
}

/** 反向查找：路径段 → key */
const KEY_LOOKUP: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(KEY_TO_PATH).map(([key, path]) => [path.slice(1), key])
  ),
  /** 非独立导航 key 的路径别名：
   * - /members 是「团队与成员」的成员 Tab；
   * - 文档站 / Issue 管理 / 历史 artifacts 均归属「任务中心」二级视图，不再各占一级入口。 */
  members: "teams",
  docs: "tasks",
  issues: "tasks",
  artifacts: "tasks",
  board: "tasks",
};

/** 非导航页（无 Dock key）的标题兜底：全路径 → 页面标题 */
const EXTRA_PAGE_TITLE: Record<string, { title: string; subtitle: string }> = {
  "/tasks/new": { title: "创建任务", subtitle: "提交需求，组建虚拟 AI 团队" },
  "/workers/[id]": { title: "Worker 详情", subtitle: "查看节点能力与运行状态" },
};

/**
 * 命令面板「导航」组 label → 路由路径。
 * 必须与 cmdk-panel.tsx DEFAULT_CMDK_NAV_ITEMS 的标签一致（该组由 NAV_ITEMS 派生，
 * 标签即 Dock 标签）；此处缺键会让对应命令项无法跳转，故随导航增删同步维护。
 */
const CMDK_NAV_PATH: Record<string, string> = {
  团队与成员: "/teams",
  任务中心: "/tasks",
  会话: "/chat",
  通知中心: "/notifications",
  "Agent 管理": "/agents",
  "Worker 节点": "/workers",
  模型管理: "/models",
  仓库管理: "/git-repos",
  技能与工具: "/skills",
  插件管理: "/plugins",
  集成渠道: "/integrations",
  统计看板: "/stats",
  工作空间: "/workspaces",
  系统管理: "/system",
};

/**
 * 导航 key → 可见性判定（对齐后端守卫语义，ISSUE-005 + Task 14 全局团队）：
 * - 无条目的 key（models）→ 后端无权限点（成员只读），始终显示；
 * - teams/agents/workers/skills → 矩阵 view 权限点（PermissionGuard teams:view 等）；
 * - plugins → WorkspaceAdminGuard：平台管理员或当前空间管理员；
 * - users/roles/memories 已收敛至「系统管理」→ isPlatformAdmin 语义。
 * 全局 team ≠ 开放：仍需 PermissionGuard teams:view，未授权限的不显示入口（后端同 403）。
 */
type VisibilityCheck = (user: User | null) => boolean;

const NAV_VISIBLE: Record<string, VisibilityCheck> = {
  teams: (user) => hasPermission(user?.permissions, "teams"),
  tasks: (user) => hasPermission(user?.permissions, "tasks"),
  chat: (user) => hasPermission(user?.permissions, "chats"),
  docs: (user) => hasPermission(user?.permissions, "artifacts"),
  issues: (user) => hasPermission(user?.permissions, "tasks"),
  members: (user) => hasPermission(user?.permissions, "members"),
  agents: (user) => hasPermission(user?.permissions, "agents"),
  workers: (user) => hasPermission(user?.permissions, "workers"),
  monitor: (user) => hasPermission(user?.permissions, "workers"),
  skills: (user) => hasPermission(user?.permissions, "skills"),
  plugins: canManageCurrentSpace,
  // 统计看板 = 跨团队经营数据，仅平台管理员（与后端 AdminGuard 同一口径，
  // 前端闸门只是提前收敛体验；真正的门在服务端 controller）。
  stats: (user) => isPlatformAdmin(user?.permissions),
  // 工作空间（我的空间 + 成员管理）：所有登录用户可见；
  // 创建/邀请/迁移等能力由后端按空间角色与平台管理员判定。
  workspaces: () => true,
  system: (user) => isPlatformAdmin(user?.permissions),
};

/** 路由首段 → 访问所需判定（旧管理路由在迁移完成前保留访问守卫） */
const ROUTE_GUARD: Record<string, VisibilityCheck> = {
  ...NAV_VISIBLE,
  users: (user) => isPlatformAdmin(user?.permissions),
  roles: (user) => isPlatformAdmin(user?.permissions),
  memories: (user) => isPlatformAdmin(user?.permissions),
};

/** 角色显示名（对齐 users 页 ROLE_LABEL：admin→管理员 / member→成员 / 其余原名） */
const ROLE_LABEL: Record<string, string> = {
  admin: "平台管理员",
  member: "平台成员",
};

function roleLabel(name?: string): string {
  return name ? (ROLE_LABEL[name] ?? name) : "";
}

/** 页面标题（顶栏左侧，无面包屑时展示；对齐各页原型 NavTopBar） */
const PAGE_TITLE: Record<string, { title: string; subtitle: string }> = {
  teams: { title: "团队与成员", subtitle: "团队列表与平台成员库 · 一个入口" },
  tasks: { title: "任务中心", subtitle: "任务 · Issue · 文档，跨团队协作总览" },
  chat: { title: "会话", subtitle: "群聊与成员私聊 · 微信式会话列表" },
  notifications: { title: "通知中心", subtitle: "全局通知 · 提醒设置与外部渠道推送" },
  docs: { title: "文档站", subtitle: "团队产出物 · 预览与版本" },
  members: { title: "团队与成员", subtitle: "团队列表与平台成员库 · 一个入口" },
  issues: { title: "Issue 管理", subtitle: "任务内 issue 协作与状态流转" },
  agents: { title: "Agent 管理", subtitle: "配置角色、技能与权限" },
  workers: { title: "Worker 节点", subtitle: "查看与管理 Worker 节点" },
  monitor: {
    title: "运行监控",
    subtitle: "Worker 资源曲线 · 控制面运行指标 · 派发 / MCP / 权限 / 看门狗",
  },
  models: { title: "模型管理", subtitle: "Provider 凭证与模型管理" },
  "git-repos": { title: "仓库管理", subtitle: "git 仓库凭证与 Agent 授权" },
  skills: { title: "技能与工具", subtitle: "管理技能库与工具注册" },
  plugins: { title: "插件管理", subtitle: "管理 OpenCode 插件来源、options 与 Worker 安装状态" },
  integrations: { title: "集成渠道", subtitle: "外部渠道双向集成（企微智能机器人 + 通用 Webhook）" },
  stats: { title: "统计看板", subtitle: "跨团队 · 日/周/月粒度 · 任务/产出物/Token/成本与效率质量" },
  workspaces: {
    title: "工作空间",
    subtitle: "空间=租户 · 数据/模型/Worker/成员按空间隔离 · 平台资源只读共享",
  },
  system: { title: "系统管理", subtitle: "平台管理 · 用户账号 · 角色权限 · Agent 记忆" },
};

/** 动态段路由优先判定：/workers/:id → Worker 详情 */
function resolvePageTitle(pathname: string): { title: string; subtitle: string } {
  const parts = pathname.split("/").filter(Boolean);
  // /workers/install 是安装向导，不是节点详情 —— 先命中这一条（否则会落到"Worker 详情"）
  if (parts[0] === "workers" && parts[1] === "install") {
    return { title: "安装 Worker 节点", subtitle: "选择引擎 · 一键命令 · 注册入池" };
  }
  if (parts[0] === "workers" && parts.length === 2) {
    return EXTRA_PAGE_TITLE["/workers/[id]"];
  }
  // /teams/:id/stats → 团队统计详情（与团队会话/看板同属团队上下文，但标题要独立）
  if (parts[0] === "teams" && parts.length === 3 && parts[2] === "stats") {
    return { title: "团队统计详情", subtitle: "单团队 · 周期/质量/成员产能" };
  }
  const exact = EXTRA_PAGE_TITLE[pathname];
  if (exact) return exact;
  // /docs（团队文档站）与 /docs/[taskId] 都是独立工作区页：此前未命中任何映射，
  // 落到兜底标题「任务看板」——顶栏写着"任务看板"而内容是文档站（用户实测错位）。
  if (parts[0] === "docs") {
    return { title: "文档站", subtitle: "团队产出物 · 预览与版本" };
  }
  const key = pathToKey(pathname);
  return PAGE_TITLE[key] ?? { title: "任务", subtitle: "" };
}

/** 深层页面的面包屑（上级层带 href 可点击返回）；未命中的页面仍展示 title/subtitle。 */
function resolveBreadcrumb(pathname: string): BreadcrumbItem[] | undefined {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "tasks" && parts[1] === "new") {
    return [{ label: "任务中心", href: "/tasks" }, "创建任务"];
  }
  if (parts[0] === "docs") {
    return [{ label: "任务中心", href: "/tasks?tab=docs" }, "文档站"];
  }
  if (parts[0] === "issues") {
    return [{ label: "任务中心", href: "/tasks?tab=issues" }, "Issue 管理"];
  }
  if (parts[0] === "teams" && parts[1] === "new") {
    return [{ label: "团队与成员", href: "/teams" }, "新建团队"];
  }
  if (parts[0] === "teams" && parts[1] === "join") {
    return [{ label: "团队与成员", href: "/teams" }, "加入团队"];
  }
  if (parts[0] === "teams" && parts.length === 2) {
    return [{ label: "团队与成员", href: "/teams" }, "团队详情"];
  }
  if (parts[0] === "teams" && parts[2] === "stats") {
    return [{ label: "团队与成员", href: "/teams" }, "团队统计"];
  }
  if (parts[0] === "workers" && parts[1] === "install") {
    return [{ label: "Worker 节点", href: "/workers" }, "安装 Worker"];
  }
  if (parts[0] === "workers" && parts.length === 2) {
    return [{ label: "Worker 节点", href: "/workers" }, "Worker 详情"];
  }
  return undefined;
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const isMobile = useIsMobile();
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const logout = useAuthStore((s) => s.logout);
  const switchWorkspace = useAuthStore((s) => s.switchWorkspace);
  const viewWorkspace = useAuthStore((s) => s.viewWorkspace);
  const setViewWorkspace = useAuthStore((s) => s.setViewWorkspace);
  const queryClient = useQueryClient();
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [cmdkOpen, setCmdkOpen] = useState(false);

  const activeKey = pathToKey(pathname);
  const page = resolvePageTitle(pathname);
  const breadcrumb = resolveBreadcrumb(pathname);

  // zustand persist 水合为异步 Promise 链：渲染时可能尚未完成。
  // 统一在 effect 中订阅，避免 useState 初始化与 hydrate 时序竞争。
  const [hydrated, setHydrated] = useState(false);

  // 登录守卫：确认水合完成且未登录时跳转 /login
  useEffect(() => {
    // 竞态修复：zustand persist 的 rehydrate 可能在「渲染后、effect 前」就已完成，
    // 此时先注册 onFinishHydration 会永远收不到回调（部分路由因此不执行路由守卫，
    // 非平台管理员直接输 URL 可停留在 /system/* 页面）。先订阅、再补一次状态检查。
    const unsub = useAuthStore.persist.onFinishHydration(() => setHydrated(true));
    // 先订阅再检查：兼容「水合在渲染后、effect 前已完成」的时序。
    if (useAuthStore.persist.hasHydrated()) {
      setHydrated(true);
    }
    return unsub;
  }, []);

  useEffect(() => {
    if (hydrated && !token) {
      // 保留原访问地址（如 /teams/join?token=… 邀请链接），登录后经 ?next= 回跳
      const search =
        typeof window !== "undefined" ? window.location.search : "";
      const current = `${pathname}${search}`;
      const suffix =
        pathname && !pathname.startsWith("/login")
          ? `?next=${encodeURIComponent(current)}`
          : "";
      router.replace(`/login${suffix}`);
    }
  }, [hydrated, token, router, pathname]);

  // 旧登录态自愈（M3）：升级前持久化的 user 没有 currentWorkspaceId/workspaces，
  // 水合后拉一次 /auth/profile 补全（工作空间切换器/当前空间依赖这两个字段）。
  const profileSyncedRef = useRef(false);
  useEffect(() => {
    if (!hydrated || !token || !user) return;
    if (user.currentWorkspaceId && Array.isArray(user.workspaces)) return;
    if (profileSyncedRef.current) return;
    profileSyncedRef.current = true;
    let cancelled = false;
    api
      .get<typeof user>("/auth/profile")
      .then((profile) => {
        if (!cancelled) setUser(profile);
      })
      .catch(() => {
        // 补全失败不阻塞：页面照常可用，切换器可能缺失（下次登录即恢复）
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, token, user, setUser]);

  // 权限守卫（ISSUE-005）：无权限路由 → 重定向到首个有权限的导航目标，
  // 不再渲染被禁模块骨架（后端 403 兜底之外的前端第一道闸）。
  useEffect(() => {
    if (!hydrated || !token || !user) return;
    const seg = pathname.split("/")[1] ?? "";
    const check = ROUTE_GUARD[seg];
    if (!check || check(user)) return;
    const fallback = NAV_ITEMS.find(
      (item) =>
        !NAV_VISIBLE[item.key] || NAV_VISIBLE[item.key](user),
    )?.key;
    router.replace(fallback ? KEY_TO_PATH[fallback] : "/teams");
  }, [hydrated, token, pathname, user, router]);

  // 导航过滤：受限用户仅显示有权限项；models 无后端权限点恒显示
  const visibleItems = useMemo(() => {
    if (!user) return NAV_ITEMS;
    return NAV_ITEMS.filter(
      (item) =>
        !NAV_VISIBLE[item.key] || NAV_VISIBLE[item.key](user),
    );
  }, [user]);

  // Cmd+K「导航」组过滤：与导航可见性同源，被禁路由不可从命令面板唤起
  const cmdkItems = useMemo<CmdKItem[] | undefined>(() => {
    if (!user) return undefined;
    return DEFAULT_CMDK_ITEMS.filter((item) => {
      if (item.group !== "导航") return true;
      const path = CMDK_NAV_PATH[item.label];
      if (!path) return true;
      const seg = path.split("/")[1] ?? "";
      const check = ROUTE_GUARD[seg];
      return !check || check(user);
    });
  }, [user]);

  // Cmd+K / Ctrl+K 快捷键唤起命令面板
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdkOpen(true);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  const handleSwitchWorkspace = async (workspaceId: string) => {
    if (switchingWorkspace) return;
    setSwitchingWorkspace(true);
    setWorkspaceError(null);
    try {
      // 切换成功后 token 已重签 → 清空所有查询缓存，让当前页面按新空间重新取数；
      // SSE 连接池以 token+空间 为 key，useSSE 会因 token 变化自动重连。
      await switchWorkspace(workspaceId);
      queryClient.clear();
      router.refresh();
    } catch (err) {
      setWorkspaceError(
        err instanceof Error ? err.message : "切换工作空间失败",
      );
    } finally {
      setSwitchingWorkspace(false);
    }
  };

  const goto = (key: string) => {
    const path = KEY_TO_PATH[key];
    if (path && path !== pathname) router.push(path);
  };

  const handleCmdKSelect = (label: string) => {
    setCmdkOpen(false);
    // 「操作」组快捷命令：新建任务 → /tasks/new（团队在创建页内选择）
    if (label === "新建任务") {
      const target = "/tasks/new";
      if (target !== pathname) router.push(target);
      return;
    }
    const path = CMDK_NAV_PATH[label];
    if (path && path !== pathname) router.push(path);
  };

  return (
    <div
      data-testid="app-shell"
      className="app-shell-root"
      style={{ height: "100vh", display: "flex", flexDirection: "column", position: "relative", backgroundColor: neutral[50], ...baseFont }}
    >
      {/* 跳转链接：键盘用户跳到主内容区 */}
      <a href="#app-main-content" className="skip-link" style={{ position: "absolute", left: -9999, top: 0, zIndex: 100, padding: "8px 16px", background: "var(--color-primary)", color: "#fff", fontSize: 14, fontWeight: 500, borderRadius: "0 0 8px 0", textDecoration: "none" }} onFocus={(e) => { (e.currentTarget as HTMLElement).style.left = "0"; }} onBlur={(e) => { (e.currentTarget as HTMLElement).style.left = "-9999px"; }}>跳到主内容</a>

      {/* 顶栏（文档流顶部） */}
      <NavTopBar
        breadcrumb={breadcrumb}
        title={page.title}
        subtitle={page.subtitle}
        userName={user?.displayName ?? "运营者"}
        userRole={user ? roleLabel(user.roleName) : undefined}
        onCmdKClick={() => setCmdkOpen(true)}
      >
        {/* 工作空间切换器（M3：空间=租户，数据/模型/Worker/成员按空间隔离）；窄屏隐藏 */}
        <span className="navtopbar-mobile-hide" style={{ display: "inline-flex" }}>
          <WorkspaceSwitcher
            workspaces={user?.workspaces ?? []}
            currentWorkspaceId={user?.currentWorkspaceId ?? null}
            switching={switchingWorkspace}
            onSwitch={handleSwitchWorkspace}
          />
        </span>
        {workspaceError ? (
          <span
            data-testid="workspace-switch-error"
            style={{ fontSize: fontSize.xs, color: neutral[500], maxWidth: 200 }}
            title={workspaceError}
          >
            切换失败
          </span>
        ) : null}
        {/* 主题切换（常驻）；窄屏隐藏以腾出空间 */}
        <span className="navtopbar-mobile-hide" style={{ display: "inline-flex" }}>
          <ThemeToggle />
        </span>
        {/* 全局通知铃铛（global-notify）：常驻（窄屏也保留——通知是移动端关键入口） */}
        <NotificationBell />
        {/* 登出按钮（头像右侧插槽）：清空认证态并回到登录页 */}
        <button
          type="button"
          data-testid="logout-button"
          aria-label="退出登录"
          onClick={() => {
            logout();
            router.replace("/login");
          }}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "6px 12px",
            borderRadius: radius.md,
            border: `1px solid ${neutral[200]}`,
            backgroundColor: "var(--color-surface)",
            color: neutral[600],
            fontSize: fontSize.sm,
            fontWeight: 500,
            cursor: "pointer",
            fontFamily: fontFamily.body,
            whiteSpace: "nowrap",
          }}
        >
          <span aria-hidden style={{ fontSize: fontSize.md, lineHeight: 1 }}>↪</span>
          <span className="navtopbar-logout-text">退出登录</span>
        </button>
      </NavTopBar>

      {/* 管理员跨空间只读横幅（M3）：明确提示当前查看的是其它空间且不可写 */}
      {viewWorkspace ? (
        <div
          data-testid="workspace-view-banner"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "8px 24px",
            backgroundColor: "#FEF3C7",
            borderBottom: `1px solid ${neutral[200]}`,
            fontSize: fontSize.sm,
            fontFamily: fontFamily.body,
            color: "#92400E",
          }}
        >
          <span>
            正在以管理员身份查看「{viewWorkspace.name}」（只读）· 写操作会被拒绝
          </span>
          <button
            type="button"
            data-testid="workspace-view-exit"
            onClick={() => {
              setViewWorkspace(null);
              queryClient.clear();
              router.refresh();
            }}
            style={{
              padding: "4px 10px",
              borderRadius: radius.md,
              border: `1px solid ${neutral[200]}`,
              backgroundColor: "var(--color-surface)",
              cursor: "pointer",
              fontSize: fontSize.xs,
              fontFamily: fontFamily.body,
            }}
          >
            退出只读视图
          </button>
        </div>
      ) : null}

      {/* 内容区：左缘留白避开 Dock；Dock 限制在内容区内部，避免 16 项导航变高后盖住顶栏面包屑 */}
      <div
        data-testid="app-content"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          paddingLeft: isMobile ? 0 : CONTENT_LEFT_PAD,
          paddingBottom: isMobile ? 60 : 0,
          position: "relative",
        }}
      >
        <main id="app-main-content" style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "auto" }}>
          {children}
        </main>

        {/* 左侧 Dock 悬浮导航条（z-index 50，浮于命令面板遮罩之上） */}
        <NavDock activeKey={activeKey} items={visibleItems} onNavClick={goto} />
      </div>

      {/* Cmd+K 命令面板（受控开关） */}
      <CmdKPanel
        open={cmdkOpen}
        onClose={() => setCmdkOpen(false)}
        onSelect={handleCmdKSelect}
        items={cmdkItems}
      />
    </div>
  );
}