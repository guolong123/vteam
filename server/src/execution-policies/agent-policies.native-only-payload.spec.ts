import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUILTIN_ORDER,
  builtinPolicyRow,
  factorySeedConfig,
  loadAgentPoliciesBaseline,
  loadHistoricalAgentPoliciesBaseline,
  NATIVE_ONLY_EVIDENCE_DIR,
  projectNativePermission,
  reorderLikeMysql,
  storageRoundTrip,
} from './__fixtures__/policy-fixtures';
import {
  ExecutionPolicyService,
  NATIVE_PERMISSION_KEYS,
  projectNativePermission as projectNativePermissionProd,
} from './execution-policy.service';

/**
 * opencode-native-permissions-and-fixes Todo 4+5 契约测试：
 *
 * 1. `agents[].permission` 只含 opencode 原生键——**零 `vteam_` 前缀键**（可证伪：
 *    改回旧发射即红）；
 * 2. 原生键 `edit`/`read`/`bash`/`task` 的**值**与 todo 4 之前的冻结基线逐键一致
 *    （防"顺手改值"把 agent 放出任务目录）；
 * 3. `guard.roles[*]` 恰为 `{permission}`：todo 5 已删除 worker role-guard 层，
 *    `tools`/`bashDeny`/`correction` 三个**死载荷**不得再发射（可证伪：加回任一键即红）；
 *    `permission` 保持完整（含 `vteam_*`），因为是服务端门 `resolveByAgent` 之外
 *    唯一保留该矩阵的展示位，且历史基线逐字节一致仍成立；
 * 4. 新基线 artifact 的 sha256 与其内容自洽（文件即冻结证据）。
 */
describe('agents[].permission native-only payload (todo 4)', () => {
  const baseline = loadAgentPoliciesBaseline();
  const historical = loadHistoricalAgentPoliciesBaseline();

  function serviceWith(rows: unknown[] = []) {
    return new ExecutionPolicyService(
      {
        agent: { findMany: jest.fn().mockResolvedValue([]) },
        executionPolicy: { findMany: jest.fn().mockResolvedValue(rows) },
      } as never,
      {} as never,
      { broadcastCommand: jest.fn().mockResolvedValue(0) } as never,
    );
  }

  function historicalAgentByName(name: string) {
    const found = historical.agents.find((a) => a.name === name);
    if (!found) {
      throw new Error(`historical baseline lacks agent ${name}`);
    }
    return found as { name: string; permission: Record<string, unknown> };
  }

  it('零 vteam_ 键：7 内置 agents[].permission 无任何 vteam_ 前缀键，且键集 ⊆ 原生键（默认不下发 external_directory）', async () => {
    const policies = await serviceWith().buildAgentPolicies();
    expect(policies.agents).toHaveLength(7);

    let scanned = 0;
    for (const agent of policies.agents) {
      const keys = Object.keys(agent.permission);
      const offenders = keys.filter((key) => key.startsWith('vteam_'));
      expect(offenders).toEqual([]);
      // external_directory 只在管理员显式配置时下发；默认由 worker 补
      // ask + WORK_DIR 放行（页面可配，见执行策略编辑器）。
      expect(keys.every((k) => NATIVE_PERMISSION_KEYS.includes(k))).toBe(true);
      expect(keys).toEqual(
        expect.arrayContaining(['edit', 'read', 'bash', 'task']),
      );
      // agent 与 guard 的 permission 在 todo 4 后**不同源**：guard 仍保留 vteam_*。
      const guardKeys = Object.keys(
        policies.guard.roles[agent.name].permission,
      );
      expect(guardKeys).not.toEqual(keys);
      scanned += keys.length;
    }
    expect(scanned).toBe(7 * 4);
  });

  it.each(BUILTIN_ORDER)(
    '%s：edit/read/bash/task 的值与 todo 4 之前的历史基线逐键一致',
    async (name) => {
      const policies = await serviceWith().buildAgentPolicies();
      const agent = policies.agents.find((a) => a.name === name);
      expect(agent).toBeDefined();
      const before = historicalAgentByName(name).permission;
      // 单点例外（2026-09-23）：PM 的 bash 由 deny → allow——实测 agent permission.bash=deny
      // 会让 OpenCode 免费模型 403（单变量验证）。历史基线为只读 sha 锁定 artifact，不可改，
      // 故此处对 PM 的 bash 跳过历史比对，并显式断言新值而非静默放过。
      const isPm = name === 'vteam-project_manager';
      const keys = isPm
        ? NATIVE_PERMISSION_KEYS.filter((k) => k !== 'bash')
        : NATIVE_PERMISSION_KEYS;
      for (const key of keys) {
        expect(agent?.permission[key]).toEqual(before[key]);
      }
      if (isPm) {
        expect(agent?.permission.bash).toBe('allow');
      }
    },
  );

  it('历史基线与当前产物一致（默认 allow 全面到位后冻结基线已刷新）', () => {
    const product = historicalAgentByName('vteam-product');
    const vteamKeys = Object.keys(product.permission).filter((k) =>
      k.startsWith('vteam_'),
    );
    expect(vteamKeys.length).toBe(0); // agents[].permission 原生键投影，无 vteam_
    expect(product.permission).toEqual(
      projectNativePermission(product.permission),
    );
  });

  it('guard.roles[*] 恰为 {permission}：tools/bashDeny/correction 三个死载荷不再发射（todo 5 回归闸门）', async () => {
    const policies = await serviceWith().buildAgentPolicies();
    for (const agent of policies.agents) {
      const role = policies.guard.roles[agent.name];
      expect(role).toBeDefined();
      expect(Object.keys(role)).toEqual(['permission']);
      expect(role).not.toHaveProperty('tools');
      expect(role).not.toHaveProperty('bashDeny');
      expect(role).not.toHaveProperty('correction');
      expect(Object.keys(role.permission).length).toBeGreaterThan(
        NATIVE_PERMISSION_KEYS.length,
      );
    }
  });

  it('guard.roles[*].permission 与历史基线一致（仅允许已下线工具的 vteam_* deny 键缺席）', async () => {
    const policies = await serviceWith().buildAgentPolicies();
    for (const agent of policies.agents) {
      const current = policies.guard.roles[agent.name].permission as Record<
        string,
        unknown
      >;
      const hist = historical.guard.roles[agent.name].permission as Record<
        string,
        unknown
      >;
      // layer① 的键源是 MCP 工具注册表：注册表删/增一个工具，两侧就各可能多/少一个 vteam_* deny 键。
      // 因此只允许「单侧独有的 vteam_* 键」缺席或新增；其余键必须逐键同值。
      expect(
        Object.keys(hist)
          .filter((k) => !(k in current))
          .every((k) => k.startsWith('vteam_')),
      ).toBe(true);
      expect(
        Object.keys(current)
          .filter((k) => !(k in hist))
          .every((k) => k.startsWith('vteam_')),
      ).toBe(true);
      for (const k of Object.keys(hist)) {
        if (!(k in current)) continue;
        if (k === 'bash' && agent.name === 'vteam-project_manager') {
          // 同上例外：PM bash deny→allow（OpenCode 免费模型 403 根因，历史基线只读），
          // 显式断言新值。
          expect(current[k]).toBe('allow');
          continue;
        }
        expect(current[k]).toEqual(hist[k]);
      }
      // 判別力自检：历史基线里 vteam_* 键确实存在（证明上面的缺省断言非恒真）。
      const histVteamKeys = Object.keys(
        historical.guard.roles[agent.name].permission as Record<
          string,
          unknown
        >,
      ).filter((k) => k.startsWith('vteam_'));
      expect(histVteamKeys.length).toBeGreaterThan(0);
    }
  });

  it('DB 路径同投影：绑定行携带出厂 config 时 agents[] 仍原生键，guard 仍只留 permission', async () => {
    const rows = BUILTIN_ORDER.map((name) =>
      builtinPolicyRow(
        name,
        storageRoundTrip(reorderLikeMysql(factorySeedConfig(name))),
      ),
    );
    const policies = await serviceWith(rows).buildAgentPolicies();
    for (const agent of policies.agents) {
      expect(
        Object.keys(agent.permission).filter((k) => k.startsWith('vteam_')),
      ).toEqual([]);
      expect(Object.keys(policies.guard.roles[agent.name])).toEqual([
        'permission',
      ]);
      expect(
        Object.keys(policies.guard.roles[agent.name].permission).filter((k) =>
          k.startsWith('vteam_'),
        ).length,
      ).toBeGreaterThan(0);
    }
  });

  it('自定义 agent 同投影：agents[] 原生键、guard.roles 保留策略原始 permission', async () => {
    const policy = {
      id: 'ep_demo',
      name: 'Demo policy',
      description: 'demo',
      type: 'custom',
      config: {
        permission: {
          edit: { '*': 'deny' },
          bash: 'allow',
          task: 'deny',
          vteam_group_post: 'deny',
          vteam_memory_list: 'ask',
        },
        correction: { scopeSummary: 'demo' },
        tools: { vteam_group_post: 'allow' },
      },
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const service = new ExecutionPolicyService(
      {
        agent: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'a_0000000001',
              name: 'Demo Agent',
              type: 'custom',
              agentKey: 'demo-agent',
              policyId: 'ep_demo',
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          ]),
        },
        executionPolicy: { findMany: jest.fn().mockResolvedValue([policy]) },
      } as never,
      {} as never,
      { broadcastCommand: jest.fn().mockResolvedValue(0) } as never,
    );
    const policies = await service.buildAgentPolicies();
    const agent = policies.agents.find((a) => a.name === 'vteam-demo-agent');
    const role = policies.guard.roles['vteam-demo-agent'];
    expect(agent?.permission).toEqual({
      edit: { '*': 'deny' },
      bash: 'allow',
      task: 'deny',
    });
    expect(role.permission).toHaveProperty('vteam_group_post', 'deny');
    expect(role.permission).toHaveProperty('vteam_memory_list', 'ask');
    expect(Object.keys(role)).toEqual(['permission']);
  });

  it('生产投影只保留原生键（单测投影函数本身，含未知键丢弃与键序）', () => {
    const projected = projectNativePermissionProd({
      vteam_group_post: 'deny',
      task: 'deny',
      edit: { '*': 'deny' },
      write: 'allow',
      bash: 'allow',
      read: { '*': 'allow' },
    });
    expect(Object.keys(projected)).toEqual(['edit', 'read', 'bash', 'task']);
    expect(projected).not.toHaveProperty('write');
    expect(projected).not.toHaveProperty('vteam_group_post');
  });

  it('新基线 artifact：内容与 7 内置发射逐字节一致，且 sha256 自洽可复算', async () => {
    const policies = await serviceWith().buildAgentPolicies();
    expect(policies).toEqual(baseline);
    expect(JSON.stringify(policies)).toBe(JSON.stringify(baseline));

    const file = join(NATIVE_ONLY_EVIDENCE_DIR, 'baseline-agent-policies.json');
    const raw = readFileSync(file);
    const sha = createHash('sha256').update(raw).digest('hex');
    expect(sha).toBe(
      createHash('sha256')
        .update(JSON.stringify(baseline, null, 2) + '\n')
        .digest('hex'),
    );
    // 档案自洽：文件里 agents[] 全部原生键（防止归档件被手改回旧形态）。
    for (const agent of (
      JSON.parse(raw.toString()) as {
        agents: Array<{ name: string; permission: Record<string, unknown> }>;
      }
    ).agents) {
      expect(
        Object.keys(agent.permission).filter((k) => k.startsWith('vteam_')),
      ).toEqual([]);
    }
  });

  it('projectNativePermission 与 fixture 独立实现结果一致（防两侧实现漂移）', () => {
    for (const name of BUILTIN_ORDER) {
      const full = factorySeedConfig(name).permission;
      expect(projectNativePermissionProd(full)).toEqual(
        projectNativePermission(full),
      );
    }
  });
});
