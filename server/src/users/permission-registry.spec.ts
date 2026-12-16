import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  IMPLEMENTED_PERMISSION_POINTS,
  PERMISSION_ACTIONS,
  PERMISSION_RESOURCES,
  SYSTEM_ONLY_PERMISSION_POINTS,
} from './roles.constants';

/**
 * 权限点登记表 ↔ 后端守卫的 CI 对照。
 *
 * 扫描 `src/**\/*.ts`（排除 spec）里的 `@RequirePermission('resource.action')`，
 * 必须与 `roles.constants.ts` 的两个登记表完全一致：
 * - 矩阵内权限点 → IMPLEMENTED_PERMISSION_POINTS
 * - 系统级权限点 → SYSTEM_ONLY_PERMISSION_POINTS
 *
 * 这样「加了守卫忘了登记」或「登记了但没有守卫」都会在 CI 红掉，
 * 不再依赖前端手写白名单。
 */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** 去掉块注释与整行注释，避免把文档示例当成真实守卫。 */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function guardedPermissionPoints(): string[] {
  const points = new Set<string>();
  for (const file of walk(join(__dirname, '..'))) {
    const code = stripComments(readFileSync(file, 'utf8'));
    for (const match of code.matchAll(/@RequirePermission\('([^']+)'\)/g)) {
      points.add(match[1]);
    }
  }
  return [...points].sort();
}

describe('权限点登记表（单一来源）', () => {
  it('每个字面量 @RequirePermission 都已登记', () => {
    const declared = new Set<string>([
      ...IMPLEMENTED_PERMISSION_POINTS,
      ...SYSTEM_ONLY_PERMISSION_POINTS,
    ]);
    for (const point of guardedPermissionPoints()) {
      expect(declared.has(point)).toBe(true);
    }
  });

  it('矩阵内每个登记点都有守卫', () => {
    const found = new Set(guardedPermissionPoints());
    for (const point of IMPLEMENTED_PERMISSION_POINTS) {
      expect(found.has(point)).toBe(true);
    }
  });

  it('矩阵权限点的资源/操作都在 PERMISSION_RESOURCES / ACTIONS 内', () => {
    for (const point of IMPLEMENTED_PERMISSION_POINTS) {
      const [resource, action] = point.split('.');
      expect(PERMISSION_RESOURCES).toContain(resource);
      expect(PERMISSION_ACTIONS).toContain(action);
    }
  });

  it('系统级权限点不混进矩阵', () => {
    for (const point of SYSTEM_ONLY_PERMISSION_POINTS) {
      const [resource] = point.split('.');
      expect(PERMISSION_RESOURCES).not.toContain(resource);
    }
  });
});
