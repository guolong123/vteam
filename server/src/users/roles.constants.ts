/**
 * 角色权限矩阵常量（Phase 3 T8，对齐 docs/agent-platform/prototypes/role-permission）。
 * 8 资源 × 6 操作；三态：true=允许 / false=禁止 / undefined=未配置（视为禁止）。
 */

/** 10 个平台资源域（原型 RESOURCES 的英文 key + 渠道集成 + 全局团队） */
export const PERMISSION_RESOURCES = [
  'tasks', // 任务
  'chats', // 群聊
  'artifacts', // 产出物
  'agents', // Agent 配置
  'workers', // Worker 节点
  'skills', // 技能工具
  'users', // 用户管理
  'roles', // 权限配置
  'channels', // 集成渠道
  'teams', // 全局团队
  'members', // 成员库
] as const;

/**
 * 已接入后端守卫（@RequirePermission）且属于权限矩阵的权限点。
 *
 * 单一事实来源：`permission-registry.spec.ts` 会扫描源码中的
 * @RequirePermission 与本文对照，任何一侧漂移都会 CI 失败。
 * 新增守卫时必须同步这里（或 SYSTEM_ONLY_PERMISSION_POINTS）。
 */
export const IMPLEMENTED_PERMISSION_POINTS = [
  'agents.create',
  'agents.delete',
  'agents.edit',
  'agents.view',
  'artifacts.create',
  'artifacts.edit',
  'artifacts.view',
  'channels.manage',
  'chats.create',
  'chats.delete',
  'chats.edit',
  'chats.view',
  'members.create',
  'members.delete',
  'members.edit',
  'members.view',
  'skills.create',
  'skills.edit',
  'skills.view',
  'tasks.create',
  'tasks.edit',
  'tasks.review',
  'tasks.view',
  'teams.create',
  'teams.delete',
  'teams.edit',
  'teams.view',
  'workers.delete',
  'workers.edit',
  'workers.view',
] as const;

/**
 * 已接入守卫、但**不属于** 8/11×6 角色矩阵的权限点（系统级操作）。
 * 目前只有平台管理员的空间资源迁移。
 */
export const SYSTEM_ONLY_PERMISSION_POINTS = [
  'platform.relocate_resource',
] as const;

/**
 * 由 AdminGuard（而不是 PermissionGuard 矩阵）管控的资源域。
 * 矩阵页对它们展示但置灰，语义是「由平台管理员统一管控」。
 */
export const ADMIN_GUARD_PERMISSION_RESOURCES = ['users', 'roles'] as const;

/** 6 个操作（原型 ACTIONS：查看/创建/编辑/删除/验收/管理） */
export const PERMISSION_ACTIONS = [
  'view',
  'create',
  'edit',
  'delete',
  'review',
  'manage',
] as const;

/** 空矩阵：8 资源 × 6 操作全 false（POST /roles 未传 permissions 时的兜底） */
export function emptyPermissions(): Record<string, Record<string, boolean>> {
  const matrix: Record<string, Record<string, boolean>> = {};
  for (const res of PERMISSION_RESOURCES) {
    matrix[res] = {};
    for (const act of PERMISSION_ACTIONS) {
      matrix[res][act] = false;
    }
  }
  return matrix;
}

/**
 * 预置角色判断：isBuiltin=true（schema.role.is_builtin，seed 已给 admin/member 置位）。
 * name 双保险：即使存量数据 isBuiltin 缺失，也按内置名兜底只读。
 */
export const BUILTIN_ROLE_NAMES = ['admin', 'member'] as const;

export function isBuiltinRole(role: {
  isBuiltin?: boolean;
  name: string;
}): boolean {
  return (
    role.isBuiltin === true ||
    (BUILTIN_ROLE_NAMES as readonly string[]).includes(role.name)
  );
}
