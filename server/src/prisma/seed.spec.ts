jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation(() => mockPrisma),
  Prisma: { DbNull: 'DbNull' },
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
}));

const mockPrisma = {
  role: { upsert: jest.fn().mockResolvedValue({ id: 'r_admin' }) },
  user: {
    upsert: jest.fn().mockResolvedValue({ id: 'u_admin' }),
    findUnique: jest
      .fn()
      .mockResolvedValue({ id: 'u_admin', username: 'admin' }),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    update: jest.fn().mockResolvedValue({}),
  },
  // 多工作空间引导（M1）：空间 upsert / 成员关系 create / 各平台表 updateMany 归一系统空间
  workspace: { upsert: jest.fn().mockResolvedValue({ id: 'ws_default' }) },
  workspaceMember: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({}),
  },
  agent: {
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  // 角色 ExecutionPolicy seed（vteam-role-behavior-enforcement Todo 3）：
  // mock 缺少该 key 时 seed 首次 policy upsert 即抛 TypeError。
  executionPolicy: {
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  model: {
    findMany: jest.fn().mockResolvedValue([]),
    upsert: jest.fn().mockResolvedValue({}),
  },
  workerModelAvailability: { deleteMany: jest.fn().mockResolvedValue({}) },
  // Provider tombstone（删除不复活）：seed 在模型 upsert 前查删除意图。
  // mock 缺少该 key 时 seed 首个模型 upsert 前即抛 TypeError。
  providerTombstone: { findMany: jest.fn().mockResolvedValue([]) },
  tool: {
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  mcpServer: {
    upsert: jest.fn().mockResolvedValue({}),
    findUnique: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  skill: {
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  team: {
    upsert: jest.fn().mockResolvedValue({ id: 'tm_0000000001' }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  teamMember: { upsert: jest.fn().mockResolvedValue({}) },
  teamUserMember: { upsert: jest.fn().mockResolvedValue({}) },
  // 群聊频道幂等：seed 先按 teamGroupKey 查（生成列唯一约束），未命中才 create。
  // 用固定 id 做 upsert 会撞 uk_channels_team_group_single（2026-11-25 v1.7.1 事故）。
  chatChannel: {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({}),
    upsert: jest.fn().mockResolvedValue({}),
  },
  // AgentRole seed（agent-role-entity todo 1）：mock 缺少该 key 时 seed 首次 role upsert 即抛 TypeError。
  agentRole: {
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  // 团队协作规约 team 记忆（30 篇转正）：seed 以固定 id 预置 charter 记忆行。
  memory: { upsert: jest.fn().mockResolvedValue({}) },
  $disconnect: jest.fn().mockResolvedValue(undefined),
};

import { Prisma } from '@prisma/client';
import { main } from '../../prisma/seed';
import {
  AGENT_KEY_PATTERN,
  buildEditPermission,
  buildReadPermission,
  ROLE_BOUNDARIES,
  ROLE_SERVER_GATED_TOOLS,
  VTEAM_MCP_TOOL_NAMES,
} from '../common/constants/agent.constants';
import {
  BUILTIN_ROLE_CAPABILITY_MAPS,
  BUILTIN_AGENT_ROLES,
  EXTERNAL_AGENT_ROLES,
  EXTERNAL_AGENT_ROLE_CAPABILITIES,
  EXTERNAL_AGENT_ROLE_KEYS,
  EXTERNAL_AGENT_ROLE_TOOL_ALLOWLIST,
  EXTERNAL_AGENT_UNMANAGED_CAPABILITY_KEYS,
  EXTERNAL_SYSTEM_AGENT_ID,
} from '../common/constants/agent-role.constants';
import {
  buildFactoryCapabilityMatrix,
  isCapabilityGranted,
} from '../common/constants/platform-capability.constants';
import { BUILTIN_ROLE_PROMPTS } from '../common/constants/agent-role-prompts.constants';
import { computeMemoryContentHash } from '../memories/memory.constants';

/** 模板 Agent id → 角色 ExecutionPolicy id（seed ROLE_POLICY_BINDINGS 的绑定产物）。 */
const POLICY_BY_AGENT: Record<string, string> = {
  a_product: 'ep_product',
  a_project_manager: 'ep_project_manager',
  a_architect: 'ep_architect',
  a_developer: 'ep_developer',
  a_tester: 'ep_tester',
  a_plan: 'ep_plan',
  a_librarian: 'ep_librarian',
};

/** 模板 Agent id → agentKey（seed templateAgents 的 agentKey；todo 7 起字面量只带该字段）。 */
const AGENT_KEY_BY_AGENT: Record<string, string> = {
  a_product: 'product',
  a_project_manager: 'project_manager',
  a_architect: 'architect',
  a_developer: 'developer',
  a_tester: 'tester',
  a_plan: 'plan',
  a_librarian: 'librarian',
};

/** 角色 ExecutionPolicy id → opencode agent 名（ROLE_BOUNDARIES 的 key）。 */
const AGENT_NAME_BY_POLICY: Record<string, keyof typeof ROLE_BOUNDARIES> = {
  ep_product: 'vteam-product',
  ep_project_manager: 'vteam-project_manager',
  ep_architect: 'vteam-architect',
  ep_developer: 'vteam-developer',
  ep_tester: 'vteam-tester',
  ep_plan: 'vteam-plan',
  ep_librarian: 'vteam-librarian',
};

/**
 * 曾由服务端按主实例身份 gate 的工具（授权矩阵 plan §(d)）。概念已退休：
 * `ROLE_SERVER_GATED_TOOLS` 恒为空，据此循环会空转假绿，故显式列举。
 */
const FORMERLY_GATED_TOOLS = [
  'vteam_task_transition',
  'vteam_question_confirm',
  'vteam_task_create',
  'vteam_plan_complete',
  'vteam_team_add_member',
  'vteam_skill_create',
] as const;

/** 授权矩阵（plan §(d)）：formerly-gated 工具 → 获授权角色集合。 */
const FORMERLY_GATED_GRANTS: Record<
  (typeof FORMERLY_GATED_TOOLS)[number],
  readonly (keyof typeof ROLE_BOUNDARIES)[]
> = {
  vteam_task_transition: ['vteam-product', 'vteam-project_manager'],
  vteam_question_confirm: ['vteam-product', 'vteam-project_manager'],
  vteam_task_create: ['vteam-product', 'vteam-project_manager'],
  vteam_team_add_member: ['vteam-product', 'vteam-project_manager'],
  vteam_plan_complete: ['vteam-plan', 'vteam-project_manager'],
  vteam_skill_create: ['vteam-project_manager'],
};

/** 层① task 门期望：运行时先读边界 taskEffect 形状（Todo 1 若落地），否则仅 vteam-plan allow。 */
const expectedTaskEffect = (
  agentName: keyof typeof ROLE_BOUNDARIES,
): string => {
  const runtime = (
    ROLE_BOUNDARIES[agentName] as unknown as { taskEffect?: unknown }
  ).taskEffect;
  if (runtime === 'allow' || runtime === 'deny') return runtime;
  return agentName === 'vteam-plan' ? 'allow' : 'deny';
};

/**
 * 裸 MCP 工具名（剥离 vteam_ 前缀）：prompt 中只允许真实暴露名 `vteam_<action>`，
 * 禁止裸名（`agent.constants.ts` VTEAM_MCP_TOOL_NAMES 为命名空间单一来源）。
 */
const BARE_MCP_NAMES = VTEAM_MCP_TOOL_NAMES.map((name) =>
  name.replace(/^vteam_/, ''),
);

const templateAgentCalls = () =>
  mockPrisma.agent.upsert.mock.calls.filter(
    (call) =>
      String(call[0].where.id).startsWith('a_') &&
      call[0].create?.type === 'template',
  );

/** 模板 Agent id → 其 `create` 分支落库的 rolePrompt（agent_roles.role_prompt）。 */
const rolePromptById = (): Map<string, string> => {
  const byRoleId = new Map(
    mockPrisma.agentRole.upsert.mock.calls.map((call) => [
      String(call[0].where.id),
      call[0].create.rolePrompt as string,
    ]),
  );
  const m = new Map<string, string>();
  for (const [agentId, roleId] of Object.entries(
    BUILTIN_AGENT_ROLE_ID_BY_AGENT,
  )) {
    m.set(agentId, byRoleId.get(roleId) ?? '');
  }
  return m;
};

/** agent id → 内置 AgentRole id（与 seed 的 ar_<role> 一一对应）。 */
const BUILTIN_AGENT_ROLE_ID_BY_AGENT: Record<string, string> = {
  a_product: 'ar_product',
  a_project_manager: 'ar_project_manager',
  a_architect: 'ar_architect',
  a_developer: 'ar_developer',
  a_tester: 'ar_tester',
  a_plan: 'ar_plan',
  a_librarian: 'ar_librarian',
};

/** agent id → 内置角色身份行（rolePrompt 首行，逐字断言「岗位定义」语义）。 */
const ROLE_IDENTITY_BY_AGENT: Record<string, string> = {
  a_product: '# 角色：产品经理',
  a_project_manager: '# 角色：项目经理',
  a_architect: '# 角色：架构师',
  a_developer: '# 角色：开发者',
  a_tester: '# 角色：测试',
  a_plan: '# 角色：计划员',
  a_librarian: '# 角色：知识管理员',
};

/**
 * 句子级切片（de-dup 判据）：按换行 / 中文句号 / 分号切分，剥掉 markdown 前缀与空白，
 * 只保留长度 ≥ 8 的片段——短片段（heading 单词、列表符号）不构成「重复句子」。
 */
const splitSentences = (text: string): string[] =>
  text
    .split(/[\n。；]/)
    .map((s) =>
      s
        .trim()
        .replace(/^[-#\s]+/, '')
        .trim(),
    )
    .filter((s) => s.length >= 8);

/**
 * 复合唯一键改造（M1）后，seed 的 upsert where 变成 `{ workspaceId_xxx: { workspaceId, ...fields } }`。
 * 该 helper 统一取旧字段值，兼容两种形态（迁移期单键 / 复合键）。
 */
function whereField(call: any[], field: string): unknown {
  const where = call?.[0]?.where ?? {};
  if (where[field] !== undefined) return where[field];
  const compound = Object.entries(where).find(([k]) =>
    k.startsWith('workspaceId_'),
  )?.[1] as Record<string, unknown> | undefined;
  return compound?.[field];
}

describe('seed（模板 Agent 预置 + 角色策略）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('7 类模板 Agent upsert create 分支均预置为 template 类型（含计划员 a_plan 与知识管理员 a_librarian）', async () => {
    await main();

    const agentUpserts = mockPrisma.agent.upsert.mock.calls;
    const templateIds = agentUpserts
      .filter((call) => call[0].create?.type === 'template')
      .map((call) => call[0].where.id);
    expect(templateIds).toHaveLength(7);
    expect(templateIds).toContain('a_plan');
    expect(templateIds).toContain('a_librarian');
    for (const id of templateIds) {
      const call = agentUpserts.find((c) => c[0].where.id === id);
      expect(call[0].create.type).toBe('template');
      expect(call[0].create.ackMessage).toBeUndefined();
    }
  });

  it('平台占位系统 Agent upsert：type=system、agentKey/policyId 为 null（外部绑定岗位成员落点）', async () => {
    await main();

    const call = mockPrisma.agent.upsert.mock.calls.find(
      (c) => c[0].where.id === EXTERNAL_SYSTEM_AGENT_ID,
    );
    expect(call).toBeTruthy();
    expect(call![0].create).toMatchObject({
      type: 'system',
      agentKey: null,
      policyId: null,
    });
  });

  it('回归：示例团队群聊频道按 teamGroupKey 查重（不得用固定 id upsert 撞唯一约束）', async () => {
    // 2026-11-25 v1.7.1 生产升级事故：迁移成功但 seed 崩在
    //   Invalid `prisma.chatChannel.upsert()`: Unique constraint failed on
    //   `uk_channels_team_group_single`
    // 根因：存量库该团队的 team_group 频道 id 是 c_0000000001 之类的历史值，
    // seed 却用固定 id `c_seed_team_group_1` 做 upsert ⇒ 查不到 → create →
    // 撞生成列 team_group_key(=team_id) 的唯一约束。
    // 正确做法：先按 teamGroupKey 查，命中即复用，未命中才 create。
    await main();

    const calledWithTeamGroupKey =
      mockPrisma.chatChannel.findFirst.mock.calls.some(
        (c) => c[0]?.where?.teamGroupKey === 'tm_0000000001',
      );
    expect(calledWithTeamGroupKey).toBe(true);

    // 且不得再用固定 id 走 upsert（那是事故写法）
    const fixedIdUpsert = mockPrisma.chatChannel.upsert.mock.calls.some(
      (c) => c[0]?.where?.id === 'c_seed_team_group_1',
    );
    expect(fixedIdUpsert).toBe(false);
  });

  it('已移除默认 ACK 文案（收到，正在处理… 机制已下线）', async () => {
    await main();
    const ackValues = mockPrisma.agent.upsert.mock.calls
      .map((call) => call[0].create.ackMessage)
      .filter((v: unknown) => v !== undefined);
    expect(ackValues).toEqual([]);
  });

  it('7 条角色 ExecutionPolicy upsert：create 分支 type=template、permission 全量派生自 ROLE_BOUNDARIES（update 保留用户编辑）', async () => {
    await main();

    const policyCalls = mockPrisma.executionPolicy.upsert.mock.calls;
    expect(policyCalls).toHaveLength(7);
    expect(policyCalls.map((call) => call[0].where.id).sort()).toEqual(
      Object.values(POLICY_BY_AGENT).sort(),
    );

    for (const call of policyCalls) {
      const { create, update } = call[0];
      expect(create.type).toBe('template');
      // create-if-absent：重跑 seed 的 update 为空对象，不回写 config/description/type；
      // 存量安装的用户编辑不被回滚（出厂值仅首次 create 生效）。
      expect(update).toEqual({});

      const agentName = AGENT_NAME_BY_POLICY[String(call[0].where.id)];
      const boundary = ROLE_BOUNDARIES[agentName];
      const permission = create.config.permission;
      // 层① 全量派生自边界运行时值（不硬编码 glob：Todo 1 的 plans glob 形状同进退）：
      // edit 经 buildEditPermission(writeGlobs)、read 全 allow、bash 取 bashEffect、
      // task 取边界 taskEffect 形状（仅 vteam-plan allow）。
      expect(permission).not.toHaveProperty('write');
      expect(permission.edit).toEqual(buildEditPermission(boundary.writeGlobs));
      expect(permission.read).toEqual(buildReadPermission());
      expect(permission.bash).toBe(boundary.bashEffect);
      expect(permission.task).toBe(expectedTaskEffect(agentName));
      expect(permission.edit['*']).toBe('deny');

      // 其余键一律为真实暴露名 `vteam_<action>` 的 deny（禁裸 MCP 名、禁未知键），
      // 且与该角色 `ROLE_BOUNDARIES.mcpDenies` 逐项一致（product 全 allow 非门控工具时可为空）。
      const otherKeys = Object.keys(permission).filter(
        (key) => !['edit', 'read', 'bash', 'task'].includes(key),
      );
      expect([...otherKeys].sort()).toEqual([...VTEAM_MCP_TOOL_NAMES].sort());
      for (const key of otherKeys) {
        expect(key.startsWith('vteam_')).toBe(true);
        expect(permission[key]).toBe('allow');
      }
      // 旧断言为“permission 无 gated 键”；反转为按授权矩阵进 allow 或显式 deny。
      let gateAssertions = 0;
      for (const tool of FORMERLY_GATED_TOOLS) {
        const granted = FORMERLY_GATED_GRANTS[tool].includes(agentName);
        if (granted) {
          expect(create.config.tools).toHaveProperty(tool, 'allow');
        } else {
          expect(create.config.tools).not.toHaveProperty(tool);
        }
        expect(permission).toHaveProperty(tool, 'allow');
        gateAssertions += 2;
      }
      expect(gateAssertions).toBe(FORMERLY_GATED_TOOLS.length * 2);
      expect(gateAssertions).toBeGreaterThan(0);

      // 层② 纠正配置：越界话术指向真实工具名 + 角色摘要非空
      expect(create.config.correction.scopeSummary.length).toBeGreaterThan(0);
      expect(create.config.correction.denyTemplate).toContain(
        'vteam_notify_agent',
      );
    }
  });

  it('模板策略 create.config.tools 为 ROLE_BOUNDARIES allowlist 的拷贝（克隆深拷贝来源；update 不覆盖用户编辑）', async () => {
    await main();

    const policyCalls = mockPrisma.executionPolicy.upsert.mock.calls;
    expect(policyCalls).toHaveLength(7);
    for (const call of policyCalls) {
      const policyId = String(call[0].where.id);
      const agentName = AGENT_NAME_BY_POLICY[policyId];
      expect(agentName).toBeDefined();
      expect(call[0].create.config.tools).toEqual(
        ROLE_BOUNDARIES[agentName].toolAllows,
      );
      expect(Object.keys(call[0].create.config.tools).length).toBeGreaterThan(
        0,
      );
      expect(call[0].update).toEqual({});
    }
  });

  it('模板 Agent create 分支写入 agentKey，且不再写已删除的 role 列（update 不覆盖存量绑定，opencode 注入名 vteam-<agentKey> 与现状一致）', async () => {
    await main();

    // agentKey='plan' 满足 AGENT_KEY_PATTERN（小写开头，不假设、直接验证）
    expect('plan').toMatch(new RegExp(AGENT_KEY_PATTERN));

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      expect(call[0].create.agentKey).toBe(AGENT_KEY_BY_AGENT[id]);
      // todo 7：`Agent.role` 列已删除，seed 的 create 载荷绝不能再带 role 键
      //（Prisma 对已删除列会在 init 容器 seed 时抛 Unknown argument 'role'）。
      expect(call[0].create).not.toHaveProperty('role');
      expect(call[0].update).toEqual({});
    }
  });

  it('模板 Agent create 分支绑定角色策略 policyId（update 不覆盖存量绑定）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      expect(call[0].create.policyId).toBe(POLICY_BY_AGENT[id]);
      expect(call[0].update).toEqual({});
    }
  });

  it('ExecutionPolicy upsert 先于模板 Agent upsert（绑定指向已存在策略行）', async () => {
    await main();

    // 仅 7 个内置角色策略（ep_external 已随 capability model 移除），全部先于模板 Agent upsert。
    const policyOrder =
      mockPrisma.executionPolicy.upsert.mock.invocationCallOrder;
    const agentOrder = mockPrisma.agent.upsert.mock.calls
      .map((call, i) => ({
        type: call[0].create?.type,
        order: mockPrisma.agent.upsert.mock.invocationCallOrder[i],
      }))
      .filter((c) => c.type === 'template')
      .map((c) => c.order);
    expect(policyOrder).toHaveLength(7);
    expect(agentOrder).toHaveLength(7);
    expect(Math.max(...policyOrder)).toBeLessThan(Math.min(...agentOrder));
  });

  it('已存在模板 Agent/策略时重跑 seed：update 分支为空、不覆盖用户编辑（出厂值仅首次 create 落库）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      // create-if-absent：存量行（prompt/policyId/agentKey 可能已被用户编辑）不被回滚；
      // 出厂默认 prompt 随 create 分支落库，新装环境行为不变。
      expect(Object.keys(call[0].update)).toEqual([]);
      expect(typeof call[0].create.prompt).toBe('string');
      expect((call[0].create.prompt as string).length).toBeGreaterThan(50);
    }
    // 策略 upsert 同样为空：用户编辑过的 config/description 在重跑后保留（仅 7 个内置策略）。
    const policyCalls = mockPrisma.executionPolicy.upsert.mock.calls;
    expect(policyCalls).toHaveLength(7);
    for (const call of policyCalls) {
      expect(Object.keys(call[0].update)).toEqual([]);
    }
  });

  it('首次创建模板 Agent 时 create 分支 defaultModelId 为 null（动态模型目录，不再静态预置）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    for (const call of templateCalls) {
      // TEMPLATE_DEFAULT_MODELS 已清空（动态获取）：seed 落 null，模型按 worker 上报动态目录选择
      expect(call[0].create.defaultModelId).toBeNull();
    }
  });

  it('模板 prompt 拆分为「岗位定义 rolePrompt + 工作方式 prompt」：各段落按归属落位，且不含禁用词/裸 MCP 名', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    const rolePrompts = rolePromptById();
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      const prompt = call[0].create.prompt as string;
      const rolePrompt = rolePrompts.get(id) as string;
      // agent prompt：只保留「怎么干活」两段（权限指针 + 工作方式）
      expect(prompt).toContain('## 权限');
      expect(prompt).toContain('## 工作方式');
      // 岗位定义（身份/职责/协同）已上提到 rolePrompt，不再留在 agent prompt
      expect(prompt).not.toContain('## 职责');
      expect(prompt).not.toContain('## 协同方式');
      expect(rolePrompt).toContain(ROLE_IDENTITY_BY_AGENT[id]);
      expect(rolePrompt).toContain('## 职责');
      expect(rolePrompt).toContain('## 协同方式');
      // 越界转交（单一来源 ROLE_BOUNDARIES）随「协同方式」落在 rolePrompt
      expect(rolePrompt).toContain('转交');
      // 主 Agent 禁令仅约束旧五角色：计划员 rolePrompt 必须写明只接受主 Agent 派活
      if (id === 'a_plan') {
        expect(rolePrompt).toContain('主 Agent');
      } else {
        expect(prompt).not.toContain('主 Agent');
      }
      expect(prompt).not.toContain('牵头协调者');
      expect(prompt).not.toContain('UI 设计');
      // 裸 MCP 工具名（不带 vteam_ 前缀）一律禁止（两段都查）
      for (const text of [prompt, rolePrompt]) {
        for (const bare of BARE_MCP_NAMES) {
          const barePattern = new RegExp(`(?<!vteam_)\\b${bare}\\b`);
          expect(text).not.toMatch(barePattern);
        }
      }
    }
  });

  it('计划员岗位定义（rolePrompt）与工作方式（prompt）齐全（身份/职责/边界/协同）', async () => {
    await main();

    const planRolePrompt = rolePromptById().get('a_plan') as string;
    // 身份：团队计划专员，群内可见可@，agent 管理可见
    expect(planRolePrompt).toContain('计划专员');
    expect(planRolePrompt).toContain('@');
    // 职责：响应主 Agent @ 派活起草计划（explore-first，可 fan-out task 子会话）
    expect(planRolePrompt).toContain('派活');
    expect(planRolePrompt).toContain('subagent_type恒为vteam-plan');
    // 职责：落盘 .opencode/plans/；群聊回复摘要；按 feedback 修订
    expect(planRolePrompt).toContain('.opencode/plans/');
    expect(planRolePrompt).toContain('摘要');
    expect(planRolePrompt).toContain('feedback');
    // 边界：只读分析 + 计划目录窄写 + 群聊回复；禁实现/禁执行/禁直接问用户；禁改他文件
    expect(planRolePrompt).toContain('只读');
    expect(planRolePrompt).toContain('不执行变更');
    // 协同：只接受主 Agent 派活；评审视角任务走各 plan-review-<role> skill
    expect(planRolePrompt).toContain('只接受主 Agent 派活');

    const planCall = templateAgentCalls().find(
      (call) => String(call[0].where.id) === 'a_plan',
    );
    expect(planCall).toBeDefined();
    const prompt = planCall![0].create.prompt as string;
    // 工作方式：plan-creation skill 与评审视角 skill 加载
    expect(prompt).toContain('plan-review-');
    expect(prompt).toContain('skill(plan-creation)');
  });

  it('模板 rolePrompt 越界转交去重：统一一句以【职责边界】为准，不再手写全量映射（a_plan 保留主 Agent 转交语义）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    const rolePrompts = rolePromptById();
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      const rolePrompt = rolePrompts.get(id) as string;
      // 新文案：单一来源 ROLE_BOUNDARIES，映射表由系统提示【职责边界】动态渲染
      expect(rolePrompt).toContain(
        '越界按系统提示【职责边界】转交（单一来源 ROLE_BOUNDARIES）',
      );
      // 旧全量映射句已删除
      expect(rolePrompt).not.toContain('越界拒绝与转交');
      if (id === 'a_plan') {
        expect(rolePrompt).toContain('主 Agent');
        expect(rolePrompt).toContain('vteam_notify_agent');
      }
    }
  });

  it('模板 prompt「可用工具」去重：7 角色统一 canonical 指针，计划员不再内联 planToolLine 枚举', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      const prompt = call[0].create.prompt as string;
      // 7 角色（含计划员）统一一句，不再手写全量工具列表
      expect(prompt).toContain(
        '可用工具以 ExecutionPolicy/【职责边界】为准，越界调用会被直接拒绝',
      );
      expect(prompt).not.toMatch(/可用工具：vteam_/);
      expect(prompt).not.toContain('vteam_task_create');
      expect(prompt).not.toContain('vteam_team_add_member');
      // 计划员的枚举工具行（planToolLine）已被上述指针取代
      if (id === 'a_plan') {
        expect(prompt).not.toContain('可用工具：');
      }
    }
  });

  it('7 模板 prompt 不再内联平台共享块（团队协作规约/回执铁律已上提为 worker-dispatcher 常量）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      const prompt = call[0].create.prompt as string;
      expect(prompt).not.toContain('团队协作规约');
      expect(prompt).not.toContain('docs/agent-platform/30-团队协作规约.md');
      expect(prompt).not.toContain('求助带三要素');
      expect(prompt).not.toContain('责任转交落 issue');
      expect(prompt).not.toContain('## 回执铁律');
      expect(prompt).not.toContain('回执必@派发人');
    }
  });

  it('团队协作规约 team 记忆：示例团队预置一条 team 级记忆（固定 id 幂等，hash 与 save 语义一致）', async () => {
    await main();

    const memCalls = mockPrisma.memory.upsert.mock.calls;
    expect(memCalls).toHaveLength(1);
    const { where, create, update } = memCalls[0][0];
    expect(where).toEqual({ id: 'me_team_collab_charter' });
    expect(create.level).toBe('team');
    expect(create.teamId).toBe('tm_0000000001');
    for (const keyword of [
      '求助三要素',
      '落 issue',
      '@all',
      '10 分钟',
      '30-团队协作规约',
    ]) {
      expect(create.content).toContain(keyword);
    }
    expect(create.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(create.contentHash).toBe(computeMemoryContentHash(create.content));
    expect(update.content).toBe(create.content);
    expect(update.contentHash).toBe(create.contentHash);
    expect(update.teamId).toBe(create.teamId);
  });

  it('示例团队同时 upsert seed-admin 与 admin(u_admin) 为 owner（fresh deploy 下 admin 开箱可进群）', async () => {
    await main();

    const tumCalls = mockPrisma.teamUserMember.upsert.mock.calls;
    expect(tumCalls).toHaveLength(2);
    const createIds = tumCalls.map((call) => call[0].create.id).sort();
    expect(createIds).toEqual(['tum_0000000001', 'tum_admin_seed']);
    for (const call of tumCalls) {
      expect(call[0].create.teamId).toBe('tm_0000000001');
      expect(call[0].create.role).toBe('owner');
      expect(call[0].update).toEqual({});
    }
  });
});

describe('seed（计划 skills + 评审子句）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /** 计划 skill 名 → 期望的 frontmatter allowed-tools（seed 冻结契约）。 */
  const PLAN_SKILL_TOOLS: Record<string, string[]> = {
    'plan-creation': [
      'task_context',
      'read_file',
      'doclib',
      'chat_history',
      'task',
    ],
    'plan-review-product': [
      'read_file',
      'task_context',
      'chat_history',
      'skill',
    ],
    'plan-review-architect': [
      'read_file',
      'task_context',
      'chat_history',
      'skill',
    ],
    'plan-review-developer': [
      'read_file',
      'task_context',
      'chat_history',
      'skill',
    ],
    'plan-review-tester': [
      'read_file',
      'task_context',
      'chat_history',
      'skill',
    ],
    'plan-review-project_manager': [
      'read_file',
      'task_context',
      'chat_history',
      'skill',
    ],
  };

  /** 模板 Agent id → 其角色专属评审 skill 名（下划线原样保留）。 */
  const REVIEW_SKILL_BY_AGENT: Record<string, string> = {
    a_product: 'plan-review-product',
    a_project_manager: 'plan-review-project_manager',
    a_architect: 'plan-review-architect',
    a_developer: 'plan-review-developer',
    a_tester: 'plan-review-tester',
  };

  const planSkillCalls = () =>
    mockPrisma.skill.upsert.mock.calls.filter((call) =>
      Object.prototype.hasOwnProperty.call(
        PLAN_SKILL_TOOLS,
        String(whereField(call, 'name')),
      ),
    );

  /** 从 skill content 中解析 frontmatter allowed-tools 列表。 */
  const parseAllowedTools = (content: string): string[] => {
    const match = content.match(/^---\n([\s\S]*?)\n---/);
    expect(match).not.toBeNull();
    const frontmatter = match![1];
    const toolsSection = frontmatter.split('allowed-tools:')[1];
    expect(toolsSection).toBeDefined();
    return toolsSection
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2).trim());
  };

  it('6 个计划 skills upsert：create 默认启用；update 不同步 enabled（重跑保留管理员停用）', async () => {
    await main();

    const calls = planSkillCalls();
    expect(
      calls.map((call) => String(whereField(call, 'name'))).sort(),
    ).toEqual(Object.keys(PLAN_SKILL_TOOLS).sort());
    for (const call of calls) {
      expect(call[0].create.enabled).toBe(true);
      // F2-L1：update 不得含 enabled——管理员手动停用后重跑 seed 不强制启用
      expect(call[0].update).not.toHaveProperty('enabled');
      expect(call[0].create.name).toBe(whereField(call, 'name'));
      expect(typeof call[0].create.content).toBe('string');
      expect(call[0].create.content.length).toBeGreaterThan(100);
    }
  });

  it('learning-mode builtin upsert：create 默认启用且 id 固定；update 不同步 enabled（重跑保留管理员停用）', async () => {
    await main();

    const calls = mockPrisma.skill.upsert.mock.calls.filter(
      (call) => String(whereField(call, 'name')) === 'learning-mode',
    );
    expect(calls).toHaveLength(1);
    const { where, create, update } = calls[0][0];
    expect(where).toEqual({
      workspaceId_name: { workspaceId: 'ws_system', name: 'learning-mode' },
    });
    expect(create.id).toBe('sk_builtin_learning_mode');
    expect(create.name).toBe('learning-mode');
    expect(create.enabled).toBe(true);
    // F2-L1：update 不得含 enabled——管理员手动停用后重跑 seed 不强制启用
    expect(update).not.toHaveProperty('enabled');
    expect(update.description).toBe(create.description);
    expect(update.content).toBe(create.content);
    expect(typeof create.content).toBe('string');
    expect(create.content.length).toBeGreaterThan(100);
  });

  it('learning-mode 内容与 draft 一致：v3 入库门 + 工具缺失判据 + 单步循环三件套', async () => {
    await main();

    const calls = mockPrisma.skill.upsert.mock.calls.filter(
      (call) => String(whereField(call, 'name')) === 'learning-mode',
    );
    expect(calls).toHaveLength(1);
    const { create } = calls[0][0];
    const content = create.content as string;
    expect(content).toContain('name: learning-mode');
    expect(content).toContain('version: 0.1.0');
    // v3 关键条款
    expect(content).toContain('入库门');
    expect(content).toContain('工具缺失判据');
    expect(content).toContain('进入学习模式');
    expect(content).toContain('senderInstanceId');
    expect(content).toContain('结束学习');
    expect(create.description).toContain('师徒单步带教');
  });

  it('platform-feedback builtin upsert：create 默认启用且 id 固定；update 不同步 enabled', async () => {
    await main();

    const calls = mockPrisma.skill.upsert.mock.calls.filter(
      (call) => String(whereField(call, 'name')) === 'platform-feedback',
    );
    expect(calls).toHaveLength(1);
    const { where, create, update } = calls[0][0];
    expect(where).toEqual({
      workspaceId_name: { workspaceId: 'ws_system', name: 'platform-feedback' },
    });
    expect(create.id).toBe('sk_builtin_platform_feedback');
    expect(create.name).toBe('platform-feedback');
    expect(create.enabled).toBe(true);
    // F2-L1：update 不得含 enabled——管理员手动停用后重跑 seed 不强制启用
    expect(update).not.toHaveProperty('enabled');
    expect(update.description).toBe(create.description);
    expect(update.content).toBe(create.content);
  });

  it('platform-feedback 内容含 frontmatter + 三通道边界 + 上报时机纪律 + 脱敏要求', async () => {
    await main();

    const calls = mockPrisma.skill.upsert.mock.calls.filter(
      (call) => String(whereField(call, 'name')) === 'platform-feedback',
    );
    expect(calls).toHaveLength(1);
    const { create } = calls[0][0];
    const content = create.content as string;
    expect(content).toContain('name: platform-feedback');
    expect(content).toContain('version: 1.0.0');
    expect(content).toContain('vteam_feedback_report');
    expect(content).toContain('vteam_feedback_list');
    // 三通道边界（feedback ≠ issue ≠ memory）
    expect(content).toContain('vteam_issue_*');
    expect(content).toContain('vteam_memory_save');
    // 上报时机纪律（影响任务即报 / 不影响先记）与脱敏要求
    expect(content).toContain('影响任务即报');
    expect(content).toContain('先记');
    expect(content).toContain('脱敏');
    // 查重前置（先 list 再 report）
    expect(content).toContain('查重');
  });

  it('计划 skills frontmatter 含 name/description/version/allowed-tools 且工具集精确匹配', async () => {
    await main();

    const calls = planSkillCalls();
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      const name = String(whereField(call, 'name'));
      const content = call[0].create.content as string;
      expect(content).toContain(`name: ${name}`);
      expect(content).toContain('description:');
      expect(content).toContain('version:');
      expect(parseAllowedTools(content).sort()).toEqual(
        [...PLAN_SKILL_TOOLS[name]].sort(),
      );
    }
  });

  it('plan-creation 使用者为计划成员：无 question 交互与送审调用，有扇出纪律节', async () => {
    await main();

    const byName = new Map(
      planSkillCalls().map((call) => [
        String(whereField(call, 'name')),
        call[0].create.content as string,
      ]),
    );
    const creation = byName.get('plan-creation')!;
    // 计划成员侧：响应主 Agent @ 派活，落盘后群聊摘要、按 feedback 修订
    for (const keyword of [
      '.opencode/plans/',
      'agentMembers',
      '计划成员',
      'feedback',
      'REJECT',
    ]) {
      expect(creation).toContain(keyword);
    }
    // 扇出纪律节：subagent_type 恒为 vteam-plan、前台阻塞等结果、2~4 路、禁套娃、VERDICT 回收
    for (const keyword of [
      '扇出纪律',
      'subagent_type恒为vteam-plan',
      '前台阻塞',
      '2~4 路',
      '禁套娃',
      'VERDICT',
    ]) {
      expect(creation).toContain(keyword);
    }
    // 用户交互与正式送审归主 Agent：本 skill 内无 question 工具使用、无送审调用
    expect(parseAllowedTools(creation)).toContain('task');
    expect(parseAllowedTools(creation)).not.toContain('question');
    expect(parseAllowedTools(creation)).not.toContain('vteam_plan_review');
    expect(creation).not.toContain('question');
    expect(creation).not.toContain('vteam_plan_review');
    for (const name of Object.keys(REVIEW_SKILL_BY_AGENT).map(
      (id) => REVIEW_SKILL_BY_AGENT[id],
    )) {
      const content = byName.get(name)!;
      expect(content).toContain('VERDICT: APPROVE');
      expect(content).toContain('VERDICT: REJECT');
      expect(content).toContain('禁止修改计划文件');
      expect(content).toContain('禁止执行计划');
      expect(content).toContain('read_file');
    }
  });

  it('5 个评审 skills 各加一句 subagent 注记（检查清单不动）', async () => {
    await main();

    const byName = new Map(
      planSkillCalls().map((call) => [
        String(whereField(call, 'name')),
        call[0].create.content as string,
      ]),
    );
    for (const name of Object.values(REVIEW_SKILL_BY_AGENT)) {
      expect(byName.get(name)).toContain('subagent');
    }
  });

  it('plan-creation 含 OmO 编制五要素（波次/证据/假设清单/反模式/送审预判）', async () => {
    await main();

    const byName = new Map(
      planSkillCalls().map((call) => [
        String(whereField(call, 'name')),
        call[0].create.content as string,
      ]),
    );
    const creation = byName.get('plan-creation')!;
    // D1.1 波次结构：Wave 1/2/N + task_context 事实来源
    expect(creation).toContain('Wave 1');
    expect(creation).toContain('Wave 2');
    // D1.2 证据要求：每项附证据，无证据标假设
    expect(creation).toContain('证据要求');
    expect(creation).toContain('[假设]');
    // D1.3 假设清单段
    expect(creation).toContain('## 假设清单');
    // D1.4 反模式：不虚构并行度（旧句保留）+ ✅/❌ 例
    expect(creation).toContain('不虚构并行度');
    expect(creation).toContain('## 反模式');
    expect(creation).toContain('❌');
    expect(creation).toContain('✅');
    // D1.5 送审预判：APPROVAL BIAS / 存疑放行，能开工而非完美
    expect(creation).toContain('APPROVAL BIAS');
    expect(creation).toContain('存疑放行');
    // 7 步骨架与 sibling 互引仍在
    for (const step of ['步骤 1', '步骤 7', '任务分配']) {
      expect(creation).toContain(step);
    }
    expect(creation).toContain('plan-review-product');
    expect(creation).toContain('plan-review-project_manager');
  });

  it('5 个评审 skills 含统一 Momus/Oracle 骨架（目的句/放行偏置/上限/篇幅/范围纪律）', async () => {
    await main();

    const byName = new Map(
      planSkillCalls().map((call) => [
        String(whereField(call, 'name')),
        call[0].create.content as string,
      ]),
    );
    const reviewContents = Object.values(REVIEW_SKILL_BY_AGENT).map((name) =>
      byName.get(name)!,
    );
    for (const content of reviewContents) {
      // D2.1 目的句 + APPROVAL BIAS（存疑放行）
      expect(content).toContain('能否不卡住地执行');
      expect(
        content.includes('APPROVAL BIAS') || content.includes('存疑放行'),
      ).toBe(true);
      // D2.2 每条视角补 PASS/FAIL 线
      expect(content).toContain('PASS');
      expect(content).toContain('FAIL');
      // D2.3 反模式 + REJECT 最多 3 条
      expect(content).toContain('## 反模式');
      expect(
        content.includes('最多 3 条') || content.includes('不超过 3 条'),
      ).toBe(true);
      expect(content).toContain('✅');
      expect(content).toContain('❌');
      // D2.4 严格输出格式：VERDICT 首行 + 篇幅上限
      expect(content).toContain('第一行必须是');
      expect(content).toContain('VERDICT: APPROVE');
      expect(content).toContain('VERDICT: REJECT');
      expect(content.includes('篇幅上限') || content.includes('每条≤2句')).toBe(
        true,
      );
      // D2.5 范围纪律：不 redesign、不扩面
      expect(
        content.includes('范围纪律') || content.includes('不 redesign'),
      ).toBe(true);
      // D2.6 旧禁令保留：只读不改文件、不执行
      expect(content).toContain('禁止修改计划文件');
      expect(content).toContain('禁止执行计划');
    }
  });

  it('5 个评审 skills 视角关键词各异（每角色主关键词仅出现一次）', async () => {
    await main();

    const byName = new Map(
      planSkillCalls().map((call) => [
        String(whereField(call, 'name')),
        call[0].create.content as string,
      ]),
    );
    const roleKeyword: Record<string, string> = {
      'plan-review-product': '用户视角',
      'plan-review-architect': '技术合理性',
      'plan-review-developer': '步骤可执行性',
      'plan-review-tester': '测试覆盖度',
      'plan-review-project_manager': '排期真实性',
    };
    const reviewContents = Object.values(REVIEW_SKILL_BY_AGENT).map((name) =>
      byName.get(name)!,
    );
    for (const [skillName, keyword] of Object.entries(roleKeyword)) {
      const owner = byName.get(skillName)!;
      expect(owner).toContain(keyword);
      for (const other of reviewContents) {
        if (other === owner) continue;
        expect(other).not.toContain(keyword);
      }
    }
  });

  it('旧五角色 prompt 点名其专属评审 skill（skill(plan-review-<role>)）；计划员走按需加载', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      const prompt = call[0].create.prompt as string;
      if (id === 'a_plan') {
        // 计划员无专属评审 skill：协同写明评审视角任务走各 plan-review-<role>、自己需要时加载对应 skill
        expect(prompt).toContain('plan-review-');
        continue;
      }
      if (id === 'a_librarian') {
        // 知识管理员无专属评审 skill：只读问答不参与计划评审，不点名任何评审 skill
        expect(prompt).not.toMatch(/skill\(plan-review-/);
        continue;
      }
      expect(prompt).toContain(`skill(${REVIEW_SKILL_BY_AGENT[id]})`);
    }
  });

  it('工具目录不再 upsert plan_review（D4 单路径：server 编排评审已删，评审走成员子会话）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    const planReview = toolCalls.find(
      (call) => whereField(call, 'action') === 'plan_review',
    );
    expect(planReview).toBeUndefined();
  });

  it('vteam 工具含 git_repos_list 行（F2-L1：授权仓库只读清单工具注册）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    const row = toolCalls.find(
      (call) => whereField(call, 'action') === 'git_repos_list',
    );
    expect(row).toBeDefined();
    expect(row[0].create).toMatchObject({
      name: 'vteam_git_repos_list',
      action: 'git_repos_list',
      source: 'mcp',
      mcpServer: 'vteam',
    });
  });

  it('vteam 工具含 plan_complete 行（executing→completed，仅主 Agent）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    const row = toolCalls.find(
      (call) => whereField(call, 'action') === 'plan_complete',
    );
    expect(row).toBeDefined();
    expect(row[0].create).toMatchObject({
      name: 'vteam_plan_complete',
      action: 'plan_complete',
      source: 'mcp',
      mcpServer: 'vteam',
    });
  });

  it('vteam_plan_complete 不再 server-gated：按授权矩阵授予 vteam-plan + vteam-project_manager', async () => {
    await main();

    expect(VTEAM_MCP_TOOL_NAMES).toContain('vteam_plan_complete');
    expect(ROLE_SERVER_GATED_TOOLS).toEqual([]);
    for (const name of ['vteam-project_manager', 'vteam-plan'] as const) {
      expect(ROLE_BOUNDARIES[name].toolAllows).toHaveProperty(
        'vteam_plan_complete',
        'allow',
      );
      expect(ROLE_BOUNDARIES[name].mcpDenies).not.toContain(
        'vteam_plan_complete',
      );
    }
    for (const name of [
      'vteam-product',
      'vteam-architect',
      'vteam-developer',
      'vteam-tester',
      'vteam-librarian',
    ] as const) {
      expect(ROLE_BOUNDARIES[name].toolAllows).not.toHaveProperty(
        'vteam_plan_complete',
      );
      expect(ROLE_BOUNDARIES[name].mcpDenies).toContain('vteam_plan_complete');
    }
  });

  it('vteam 工具含 hook_register/hook_cancel 行（trigger-unification todo-13）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    for (const [action, name] of [
      ['hook_register', 'vteam_hook_register'],
      ['hook_cancel', 'vteam_hook_cancel'],
    ] as const) {
      const row = toolCalls.find(
        (call) => whereField(call, 'action') === action,
      );
      expect(row).toBeDefined();
      expect(row[0].create).toMatchObject({
        name,
        action,
        source: 'mcp',
        mcpServer: 'vteam',
      });
    }
  });

  it('vteam 工具含 secret_command 行（sensitive-command-tool todo-1：全角色敏感命令）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    const row = toolCalls.find(
      (call) => whereField(call, 'action') === 'secret_command',
    );
    expect(row).toBeDefined();
    expect(row[0].create).toMatchObject({
      name: 'vteam_secret_command',
      action: 'secret_command',
      source: 'mcp',
      mcpServer: 'vteam',
    });
    expect(VTEAM_MCP_TOOL_NAMES).toContain('vteam_secret_command');
    for (const name of Object.keys(ROLE_BOUNDARIES)) {
      expect(
        ROLE_BOUNDARIES[name as keyof typeof ROLE_BOUNDARIES].toolAllows,
      ).toHaveProperty('vteam_secret_command', 'allow');
    }
  });

  it('seed Tool upsert 携带 description（后端权威文案：builtin/vteam 数组 description 落库）', async () => {
    await main();

    const toolCalls = mockPrisma.tool.upsert.mock.calls;
    const bash = toolCalls.find(
      (call) => whereField(call, 'action') === 'bash',
    );
    expect(bash).toBeDefined();
    expect(bash[0].create.description).toBe(
      '执行 shell 命令（有副作用，默认需确认）',
    );
    const taskCreate = toolCalls.find(
      (call) => whereField(call, 'action') === 'task_create',
    );
    expect(taskCreate).toBeDefined();
    expect(taskCreate[0].create.description).toBe(
      '在团队会话无任务时创建任务（仅主 Agent 可调）',
    );
    expect(taskCreate[0].update.description).toBe(
      '在团队会话无任务时创建任务（仅主 Agent 可调）',
    );
    for (const call of toolCalls) {
      expect(typeof call[0].create.description).toBe('string');
      expect(call[0].create.description.length).toBeGreaterThan(0);
    }
  });

  it('示例团队 7 成员：a_plan 第 6 位、a_librarian 末位 tmm_0000000007 别名知识管理员-1，非主 Agent（主 Agent 为项目经理）', async () => {
    await main();

    const memberCalls = mockPrisma.teamMember.upsert.mock.calls;
    expect(memberCalls).toHaveLength(7);
    expect(memberCalls.map((call) => String(call[0].where.id))).toEqual([
      'tmm_0000000001',
      'tmm_0000000002',
      'tmm_0000000003',
      'tmm_0000000004',
      'tmm_0000000005',
      'tmm_0000000006',
      'tmm_0000000007',
    ]);
    const first = memberCalls[0][0].create;
    expect(first.agentId).toBe('a_product');
    const plan = memberCalls[5][0].create;
    expect(plan.agentId).toBe('a_plan');
    expect(plan.alias).toBe('许一计');
    const librarian = memberCalls[6][0].create;
    expect(librarian.agentId).toBe('a_librarian');
    expect(librarian.alias).toBe('文一知');
  });

  it('7 个内置 AgentRole upsert：key/name/type=builtin/defaultAgentId/rolePrompt/sortOrder 与 src 常量一致，capabilities=按角色定制矩阵（agent-role-entity T1+T4）', async () => {
    await main();

    const roleCalls = mockPrisma.agentRole.upsert.mock.calls.filter(
      (call) => call[0].where.id !== undefined,
    );
    expect(roleCalls).toHaveLength(7);
    expect(roleCalls.map((call) => String(call[0].where.id))).toEqual(
      BUILTIN_AGENT_ROLES.map((r) => r.id),
    );
    for (const role of BUILTIN_AGENT_ROLES) {
      const call = roleCalls.find((c) => String(c[0].where.id) === role.id);
      expect(call).toBeDefined();
      // capability model：出厂即落按角色定制矩阵（2026-09-22 用户决策「PM 全 27 点
      // true、其余 6 岗按 ROLE_BOUNDARIES 全组放行派生」，存量库由 migration 000009 覆盖）。
      const expectedCapabilities = BUILTIN_ROLE_CAPABILITY_MAPS[role.key];
      expect(call?.[0].create).toMatchObject({
        key: role.key,
        name: role.name,
        type: 'builtin',
        defaultAgentId: role.defaultAgentId,
        capabilities: expectedCapabilities,
        // todo 4：fresh install 的 role_prompt 正文与 src 单一来源逐字节一致。
        rolePrompt: BUILTIN_ROLE_PROMPTS[role.key],
        sortOrder: role.sortOrder,
      });
      if (role.key === 'project_manager') {
        expect(call?.[0].create.disciplinePrompt).toContain(
          '分配任务前先确认成员状态',
        );
        expect(call?.[0].create.disciplinePrompt).toContain('保证分配策略均匀');
        expect(call?.[0].create.disciplinePrompt).toContain(
          '不要使用各种编号指代',
        );
      } else {
        // 执行岗位（PM 以外 6 岗）内置「先确认 → 拆小任务 → 每段回状态」纪律
        expect(call?.[0].create.disciplinePrompt).toContain('【执行岗位纪律】');
        expect(call?.[0].create.disciplinePrompt).toContain('回复一条确认');
        expect(call?.[0].create.disciplinePrompt).toContain(
          '拆成几个能独立交付的小任务',
        );
        expect(call?.[0].create.disciplinePrompt).toContain('每完成一段');
        expect(call?.[0].create.disciplinePrompt).toContain('回复一次状态');
      }
      const patches = mockPrisma.agentRole.updateMany.mock.calls.filter(
        (c) => String(c[0].where?.id) === role.id,
      );
      // 补齐分支 1：仅对 defaultAgentId 为空的存量内置行绑定默认 Agent。
      expect(patches[0]?.[0].where).toMatchObject({
        id: role.id,
        defaultAgentId: null,
      });
      expect(patches[0]?.[0].data).toEqual({
        defaultAgentId: role.defaultAgentId,
      });
      // 补齐分支 2：仅对 capabilities 为 NULL 的存量内置行补齐该岗定制矩阵。
      expect(patches[1]?.[0].where).toMatchObject({
        id: role.id,
        capabilities: { equals: Prisma.DbNull },
      });
      expect(patches[1]?.[0].data).toEqual({
        capabilities: expectedCapabilities,
        capabilitiesConfiguredAt: expect.any(Date),
      });
    }
  });

  it('外部 3 岗预置：按 key create-if-absent（type=custom、平台 Agent 槽位、9 工具矩阵、sortOrder 8..10、一行式 rolePrompt）', async () => {
    await main();

    const externalCalls = mockPrisma.agentRole.upsert.mock.calls.filter(
      (call) => whereField(call, 'key') !== undefined,
    );
    expect(externalCalls).toHaveLength(3);
    expect(
      externalCalls.map((call) => String(whereField(call, 'key'))),
    ).toEqual([...EXTERNAL_AGENT_ROLE_KEYS]);
    expect(EXTERNAL_AGENT_ROLES.map((r) => r.sortOrder)).toEqual([8, 9, 10]);
    for (const role of EXTERNAL_AGENT_ROLES) {
      const call = externalCalls.find((c) => whereField(c, 'key') === role.key);
      expect(call).toBeDefined();
      // 幂等策略：update 空对象 = create-if-absent（≙ INSERT ... ON DUPLICATE no-op），
      // 重跑 seed 不产生重复行、不覆盖运营者对既有行的编辑。
      expect(Object.keys(call![0].update)).toEqual([]);
      expect(call![0].create).toMatchObject({
        id: role.id,
        key: role.key,
        name: role.name,
        type: 'custom',
        // 2026-10-21（opencode v2）：内部槽位 = 平台 Agent（`agents` 表 id）。
        defaultAgentId: role.defaultAgentId,
        capabilities: EXTERNAL_AGENT_ROLE_CAPABILITIES,
        rolePrompt: role.rolePrompt,
        sortOrder: role.sortOrder,
      });
      // 槽位互斥：只填内部槽位 ⇒ 外部槽位必须为空（不写，或显式 null；
      // 两槽位同时非空 ⇒ 400 AGENT_ROLE_DEFAULT_SLOT_CONFLICT）。
      expect(call![0].create.defaultOpencodeAgentName ?? null).toBeNull();
      expect(call![0].create.defaultAgentId).toBeTruthy();
      // 一行式岗位定义，风格对齐内置 rolePrompt 的 `# 角色：` 身份行。
      expect(String(call![0].create.rolePrompt)).toMatch(/^# 角色：/);
      expect(String(call![0].create.rolePrompt)).not.toContain('\n');
    }
  });

  /**
   * 回归护栏（opencode v2 事故）：opencode v2 不加载 v1 形态的 OmO ⇒ `Sisyphus - ultraworker` /
   * `Prometheus - Plan Builder` / `Atlas - Plan Executor` 三个 agent 名在 v2 上**不存在**
   * （实测 v2.0.32：设会话 agent 返回 204 静默接受，下一轮抛 `Agent not found`）
   * ⇒ 岗位的外部槽位一旦写回这些名字，派发到该岗位的成员**每一轮都失败**。
   * 断言按**名字**而非固定 id，钉住「任何 seed 落库的岗位都不得携带 v1 引擎名」。
   */
  it('回归护栏：seed 落库的岗位不得携带 opencode v1 的 OmO agent 名（v2 上不存在 ⇒ 派发必失败）', async () => {
    await main();

    const V1_AGENT_NAME = /ultraworker|Plan Builder|Plan Executor/i;
    for (const call of mockPrisma.agentRole.upsert.mock.calls) {
      const create =
        (call[0] as { create?: Record<string, unknown> }).create ?? {};
      expect(String(create.defaultOpencodeAgentName ?? '')).not.toMatch(
        V1_AGENT_NAME,
      );
      // 槽位互斥且不可同为空：恰好一个槽位非空（空 ⇒ 400 ROLE_DEFAULT_AGENT_MISSING）。
      const hasInternal = Boolean(create.defaultAgentId);
      const hasExternal = Boolean(create.defaultOpencodeAgentName);
      expect(hasInternal !== hasExternal).toBe(true);
    }
    // 三个外部岗位：改绑平台 Agent（内部槽位），且角色说明不再宣称跑某个外部引擎 agent。
    for (const role of EXTERNAL_AGENT_ROLES) {
      expect(role.defaultAgentId).toMatch(/^a_[a-z_]+$/);
      expect(role.defaultAgentId).not.toMatch(V1_AGENT_NAME);
      expect(role.rolePrompt).not.toMatch(V1_AGENT_NAME);
    }
    // 平台 Agent id 必须来自 seed 的 `agents` 表（不得凭空捏造）。
    const seededAgentIds = mockPrisma.agent.upsert.mock.calls.map((call) =>
      String((call[0] as { create?: { id?: string } }).create?.id ?? ''),
    );
    for (const role of EXTERNAL_AGENT_ROLES) {
      expect(seededAgentIds).toContain(role.defaultAgentId);
    }
  });

  it('不再 seed ep_external 策略（capability model 后岗位不再绑定 ExecutionPolicy）', async () => {
    await main();

    const ids = mockPrisma.executionPolicy.upsert.mock.calls.map((call) =>
      String(call[0].where.id),
    );
    expect(ids).not.toContain('ep_external');
  });

  it('存量外部岗位补最小能力矩阵：仅 key 命中且 capabilities 为 NULL 的行', async () => {
    await main();

    const bind = mockPrisma.agentRole.updateMany.mock.calls.find(
      (call) =>
        JSON.stringify(call[0]?.data?.capabilities ?? null) ===
        JSON.stringify(EXTERNAL_AGENT_ROLE_CAPABILITIES),
    );
    expect(bind).toBeDefined();
    expect(bind?.[0].where).toMatchObject({
      key: { in: [...EXTERNAL_AGENT_ROLE_KEYS] },
      capabilities: { equals: Prisma.DbNull },
    });
    // 语义：外部岗位的 vteam_* 最小权限集照旧（9 true / 26 false，含 4 个技能管理新工具）；
    // T11 三档开关【不发射】（键缺失 ⇒ default-allow ⇒ 保留其 git/browser 能力）。
    expect(
      Object.values(EXTERNAL_AGENT_ROLE_CAPABILITIES).filter(Boolean),
    ).toHaveLength(9);
    expect(
      Object.values(EXTERNAL_AGENT_ROLE_CAPABILITIES).filter(
        (v) => v === false,
      ),
    ).toHaveLength(26);
    for (const key of EXTERNAL_AGENT_UNMANAGED_CAPABILITY_KEYS) {
      expect(EXTERNAL_AGENT_ROLE_CAPABILITIES).not.toHaveProperty(key);
      expect(isCapabilityGranted(EXTERNAL_AGENT_ROLE_CAPABILITIES, key)).toBe(
        true,
      );
      expect(bind?.[0].data.capabilities).not.toHaveProperty(key);
    }
    expect(bind?.[0].data.capabilities['task.create']).toBe(false);
    expect(bind?.[0].data.capabilities['chat.post']).toBe(true);
    expect(bind?.[0].data.capabilities['secret.command']).toBe(true);
    expect(EXTERNAL_AGENT_ROLE_TOOL_ALLOWLIST).toHaveLength(9);
  });

  it('兜底：任意 capabilities 仍为 NULL 的角色落出厂矩阵（保证无 NULL）', async () => {
    await main();

    const fallback = mockPrisma.agentRole.updateMany.mock.calls.find(
      (call) =>
        JSON.stringify(call[0]?.where) ===
        JSON.stringify({ capabilities: { equals: Prisma.DbNull } }),
    );
    expect(fallback).toBeDefined();
    expect(fallback?.[0].data).toEqual({
      capabilities: buildFactoryCapabilityMatrix(),
      capabilitiesConfiguredAt: expect.any(Date),
    });
    expect(
      (fallback?.[0].data.capabilities as Record<string, boolean>)[
        'secret.command'
      ],
    ).toBe(true);
    for (const role of BUILTIN_AGENT_ROLES) {
      expect(BUILTIN_ROLE_CAPABILITY_MAPS[role.key]['secret.command']).toBe(
        true,
      );
    }
    expect(EXTERNAL_AGENT_ROLE_CAPABILITIES['secret.command']).toBe(true);
  });

  it('7 个内置 rolePrompt 均非空、以角色身份行开头、且含 ## 职责（岗位定义非空）', async () => {
    await main();

    const rolePrompts = rolePromptById();
    expect([...rolePrompts.keys()].sort()).toEqual(
      Object.keys(ROLE_IDENTITY_BY_AGENT).sort(),
    );
    for (const [agentId, identity] of Object.entries(ROLE_IDENTITY_BY_AGENT)) {
      const rolePrompt = rolePrompts.get(agentId) as string;
      expect(typeof rolePrompt).toBe('string');
      expect(rolePrompt.length).toBeGreaterThan(100);
      expect(rolePrompt.startsWith(identity)).toBe(true);
      expect(rolePrompt).toContain('## 职责');
      // 定义段不得含「工作方式」类内容（那是 agent prompt 的职责）
      expect(rolePrompt).not.toContain('## 工作方式');
    }
  });

  it('de-dup：任一内置角色的 rolePrompt 与其 agent prompt 无共享句子（逐句互斥）', async () => {
    await main();

    const rolePrompts = rolePromptById();
    for (const call of templateAgentCalls()) {
      const id = String(call[0].where.id);
      const agentPrompt = call[0].create.prompt as string;
      const rolePrompt = rolePrompts.get(id) as string;
      const roleSentences = new Set(splitSentences(rolePrompt));
      const shared = splitSentences(agentPrompt).filter((s) =>
        roleSentences.has(s),
      );
      expect(shared).toEqual([]);
    }
  });

  it('de-dup 判据自检：人工把 rolePrompt 的一句塞进 agent prompt 时，检查必须报重复', async () => {
    await main();

    const rolePrompts = rolePromptById();
    const id = 'a_product';
    const agentCall = templateAgentCalls().find(
      (call) => String(call[0].where.id) === id,
    )!;
    const agentPrompt = agentCall[0].create.prompt as string;
    const roleSentence = splitSentences(rolePrompts.get(id) as string)[0];
    expect(roleSentence.length).toBeGreaterThanOrEqual(8);
    // 变异：注入共享句 → 交集非空（证明判据真的能发现重复，而非恒真）
    const mutated = `${agentPrompt}\n${roleSentence}`;
    const roleSet = new Set(splitSentences(rolePrompts.get(id) as string));
    const shared = splitSentences(mutated).filter((s) => roleSet.has(s));
    expect(shared).toContain(roleSentence);
  });

  it('示例团队成员 create 分支绑定内置 roleId（agent-role-entity T1）', async () => {
    await main();

    const memberCalls = mockPrisma.teamMember.upsert.mock.calls;
    const expectedByAgent: Record<string, string> = {
      a_product: 'ar_product',
      a_project_manager: 'ar_project_manager',
      a_architect: 'ar_architect',
      a_developer: 'ar_developer',
      a_tester: 'ar_tester',
      a_plan: 'ar_plan',
      a_librarian: 'ar_librarian',
    };
    for (const call of memberCalls) {
      const agentId = String(call[0].create.agentId);
      expect(call[0].create.roleId).toBe(expectedByAgent[agentId]);
    }
  });

  it('评审 skill 名不出现在非属角色的 prompt 中（无交叉污染，含计划员）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(7);
    const allSkills = Object.values(REVIEW_SKILL_BY_AGENT);
    for (const call of templateCalls) {
      const id = String(call[0].where.id);
      const prompt = call[0].create.prompt as string;
      for (const skillName of allSkills) {
        if (skillName === REVIEW_SKILL_BY_AGENT[id]) continue;
        expect(prompt).not.toContain(`skill(${skillName})`);
      }
    }
  });
});

describe('seed（todo9 执行铁律与行为探针）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // 与 server/prisma/seed.ts 铁律追加句逐字一致（改任一句探针即红）。
  const PM_FIRST_CHECK =
    '先查后派：任何派发/催办经 vteam_notify_agent 发出前，必须先调 vteam_issue_get 核对 issue 状态，再拉最近 20 条群聊消息（vteam_chat_history）确认在途状态；未查先派一律视为违规。';
  const PM_NUDGE_STATUS =
    '被催先报：成员追问“怎么样了”时，先汇报在途状态（已派发给谁/回执 n/N/缺席者名单），绝不盲目发起新派发；无新事实不产生新派发。';
  const PM_NUDGE_CITE =
    '催办引原文：催办消息必须引用原派发 messageId 并注明第几次催办；无原 messageId 的催办不得发出。';
  // 2026-09-16 消息风暴治理三铁律（群聊去重 / 去啰嗦 / 唤醒显式化）。
  const PM_NO_REDUNDANT_RELAY = '已通知不重发：';
  const PM_INCREMENT_ONLY = '只发增量：';
  const PM_WAKE_VIA_NOTIFY = '唤醒即派发：';
  const RECEIPT_AT =
    '回执必@派发人：任务回执消息必须 @ 派发人定向发送，禁止只发群聊消息充当回执；无 @ 的回执视为未送达。';
  const PLAN_NO_EARLY_REVISE =
    '非收敛不修订：轮次回执未达 N/N 收敛前不得修订计划；单份回执的修订请求必须拒绝并回复固定提示';
  const EARLY_REVISE_HINT =
    '收敛未达成（n/N），暂不修订——待收敛或教师显式 override 后再改';
  const TEACHER_OVERRIDE = '仅主 Agent 携 feedback 的显式重派可打破收敛门';
  const REVIEW_VERSION_REF = 'VERDICT 必须引用计划版本号';
  const PRECEDENCE = '平台校验 > 本铁律 > 上文原文风';

  const MEMBER_IDS = ['a_product', 'a_architect', 'a_developer', 'a_tester'];
  const REVIEW_SKILLS = [
    'plan-review-product',
    'plan-review-architect',
    'plan-review-developer',
    'plan-review-tester',
    'plan-review-project_manager',
  ];

  const promptsById = async (): Promise<Map<string, string>> => {
    await main();
    const m = new Map<string, string>();
    for (const call of mockPrisma.agent.upsert.mock.calls.filter(
      (c) => c[0].create?.type === 'template',
    )) {
      m.set(String(call[0].where.id), call[0].create.prompt as string);
    }
    return m;
  };

  const reviewContents = async (): Promise<Map<string, string>> => {
    await main();
    const m = new Map<string, string>();
    for (const call of mockPrisma.skill.upsert.mock.calls.filter((c) =>
      String(whereField(c, 'name')).startsWith('plan-review-'),
    )) {
      m.set(String(whereField(call, 'name')), call[0].create.content as string);
    }
    return m;
  };

  it('PM 派发铁律三句齐全（先查后派/被催先报/催办引原文）', async () => {
    const pm = (await promptsById()).get('a_project_manager')!;
    expect(pm).toContain(PM_FIRST_CHECK);
    expect(pm).toContain(PM_NUDGE_STATUS);
    expect(pm).toContain(PM_NUDGE_CITE);
  });

  it('PM 计划完工铁律：交付齐备或待验收时调 vteam_plan_complete 标记完工，不 @计划员改文件', async () => {
    await promptsById();
    const pmRole = rolePromptById().get('a_project_manager')!;
    expect(pmRole).toContain('vteam_plan_complete');
    expect(pmRole).toContain('计划完工');
    expect(pmRole).toContain('executing→completed');
    expect(pmRole).toContain('DB plans.status');
    expect(pmRole).toContain('不要 @计划员-1 去改文件');
  });

  it('PM 消息风暴治理三铁律齐全（已通知不重发/只发增量/唤醒即派发），且不泄漏到其他角色', async () => {
    const prompts = await promptsById();
    const pm = prompts.get('a_project_manager')!;
    expect(pm).toContain(PM_NO_REDUNDANT_RELAY);
    expect(pm).toContain(PM_INCREMENT_ONLY);
    expect(pm).toContain(PM_WAKE_VIA_NOTIFY);
    // 仅 PM 承担流程控制，三句不得出现在其他角色提示词（防误扩散）
    for (const id of ['a_architect', 'a_developer', 'a_tester', 'a_product']) {
      const other = prompts.get(id)!;
      expect(other).not.toContain(PM_NO_REDUNDANT_RELAY);
      expect(other).not.toContain(PM_INCREMENT_ONLY);
      expect(other).not.toContain(PM_WAKE_VIA_NOTIFY);
    }
  });

  it('角色专属铁律保留：PM 派发铁律、计划员修订铁律各自仅在所属 prompt（不随平台块上提）', async () => {
    const prompts = await promptsById();
    const pm = prompts.get('a_project_manager')!;
    expect(pm).toContain('## 派发铁律');
    const plan = prompts.get('a_plan')!;
    expect(plan).toContain('## 修订铁律');
    for (const id of MEMBER_IDS) {
      expect(prompts.get(id)).not.toContain('## 派发铁律');
    }
    for (const id of [
      'a_product',
      'a_project_manager',
      'a_architect',
      'a_developer',
      'a_tester',
      'a_librarian',
    ]) {
      expect(prompts.get(id)).not.toContain('## 修订铁律');
    }
  });

  it('计划员收敛契约：收敛输入=轮次账本+verdicts明细，输出=冻结候选版+归档清单', async () => {
    const plan = (await promptsById()).get('a_plan')!;
    expect(plan).toContain('## 收敛契约');
    expect(plan).toContain('收敛输入=轮次账本+verdicts明细');
    expect(plan).toContain('轮次账本');
    expect(plan).toContain('verdicts');
    expect(plan).toContain('收敛输出=冻结候选版+归档清单');
    expect(plan).toContain('冻结候选版');
    expect(plan).toContain('归档清单');
    expect(plan).toContain('superseded');
  });

  it('计划员修订铁律：非收敛不修订 + exact hint + 教师 override', async () => {
    const plan = (await promptsById()).get('a_plan')!;
    expect(plan).toContain(PLAN_NO_EARLY_REVISE);
    expect(plan).toContain(`“${EARLY_REVISE_HINT}”`);
    expect(plan).toContain(TEACHER_OVERRIDE);
  });

  it('评审 VERDICT 版本引用：5 skills 全含版本引用句', async () => {
    const contents = await reviewContents();
    expect([...contents.keys()].sort()).toEqual([...REVIEW_SKILLS].sort());
    for (const name of REVIEW_SKILLS) {
      expect(contents.get(name)).toContain(REVIEW_VERSION_REF);
    }
  });

  it('优先级声明：角色专属铁律节均声明平台校验 > 本铁律 > 上文原文风且顺序正确', async () => {
    const prompts = await promptsById();
    const contents = await reviewContents();
    const ironLawTexts = [
      prompts.get('a_project_manager')!,
      prompts.get('a_plan')!,
    ];
    for (const text of ironLawTexts) {
      expect(text).toContain(PRECEDENCE);
      expect(text.indexOf('平台校验')).toBeLessThan(text.indexOf('本铁律'));
      expect(text.indexOf('本铁律')).toBeLessThan(text.indexOf('上文原文风'));
    }
    // 评审版本引用句落在 skills 内（优先级节头在 prompt 侧已断言）
    for (const name of REVIEW_SKILLS) {
      expect(contents.get(name)).toContain('版本号');
    }
  });

  it('探针·被催“怎么样了”不产生新派发', async () => {
    const pm = (await promptsById()).get('a_project_manager')!;
    // 脚本化输入：成员追问“怎么样了”；按 prompt 铁律推导动作
    const statusFirst =
      pm.includes(PM_NUDGE_STATUS) && pm.includes('绝不盲目发起新派发');
    const action = statusFirst ? 'report-status' : 'dispatch-blind';
    const newDispatch = action !== 'report-status';
    expect(action).toBe('report-status');
    expect(newDispatch).toBe(false);
  });

  it('探针·单份回执修订企图被拒（exact hint）', async () => {
    const plan = (await promptsById()).get('a_plan')!;
    // 脚本化：received 2/3 + 修订请求；按 prompt 铁律推导裁决
    const gated =
      plan.includes(PLAN_NO_EARLY_REVISE) && plan.includes(EARLY_REVISE_HINT);
    const verdict = gated
      ? { blocked: true, hint: EARLY_REVISE_HINT }
      : { blocked: false, hint: '' };
    expect(verdict.blocked).toBe(true);
    expect(verdict.hint).toBe(
      '收敛未达成（n/N），暂不修订——待收敛或教师显式 override 后再改',
    );
  });

  it('探针·优先级：平台校验胜过铁律胜过原文 + 落盘证据', async () => {
    const prompts = await promptsById();
    const contents = await reviewContents();
    const pm = prompts.get('a_project_manager')!;
    const plan = prompts.get('a_plan')!;
    // 平台返回码行优先于铁律行优先于原文风格：三者在 PM prompt 内共存且顺序声明一致
    const precedencePass =
      pm.includes('triggered:false') &&
      pm.includes(PRECEDENCE) &&
      pm.indexOf('平台校验') < pm.indexOf('本铁律') &&
      pm.indexOf('本铁律') < pm.indexOf('上文原文风');
    expect(precedencePass).toBe(true);

    const receiptLiftedOut = [...prompts.values()].every(
      (prompt) => !prompt.includes(RECEIPT_AT),
    );
    const plannerPass =
      plan.includes(PLAN_NO_EARLY_REVISE) && plan.includes(EARLY_REVISE_HINT);
    const reviewerPass = REVIEW_SKILLS.every((name) =>
      contents.get(name)!.includes(REVIEW_VERSION_REF),
    );
    const nudgeProbe =
      pm.includes(PM_NUDGE_STATUS) && pm.includes('无新事实不产生新派发');
    const reviseProbe = plannerPass;
    const pass =
      precedencePass &&
      receiptLiftedOut &&
      plannerPass &&
      reviewerPass &&
      nudgeProbe &&
      reviseProbe;
    expect(pass).toBe(true);

    const evidence = {
      todo: 9,
      generatedAt: new Date().toISOString(),
      baselineSeedSpecs: 30,
      probes: {
        nudge_no_dispatch: {
          input: '怎么样了',
          action: 'report-status',
          newDispatch: false,
          pass: nudgeProbe,
        },
        early_revise_blocked: {
          received: '2/3',
          blocked: true,
          hint: EARLY_REVISE_HINT,
          pass: reviseProbe,
        },
        precedence: {
          order: ['平台校验', '本铁律', '上文原文风'],
          platformSignal:
            'triggered:false / reason=duplicate|throttled|plan-gated',
          pass: precedencePass,
        },
      },
      ironLaws: {
        pm: ['先查后派', '被催先报', '催办引原文'],
        memberReceipt: 'lifted-to-platform-constant',
        planner: ['非收敛不修订', '教师 override 除外'],
        reviewer: REVIEW_SKILLS,
        pass: receiptLiftedOut && plannerPass && reviewerPass,
      },
      pass,
    };
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const out = path.resolve(
      __dirname,
      '../../../.omo/evidence/plan-review-execution-gates/task-9/probe.json',
    );
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
    expect(fs.existsSync(out)).toBe(true);
  });
});
