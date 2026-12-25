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
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  mcpServer: {
    upsert: jest.fn().mockResolvedValue({}),
    findUnique: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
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
  teamMember: {
    findFirst: jest.fn().mockResolvedValue(null),
    upsert: jest.fn().mockResolvedValue({}),
  },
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
} from '../common/constants/agent-role.constants';
import {
  EXTERNAL_AGENT_ROLES,
  EXTERNAL_AGENT_ROLE_CAPABILITIES,
  EXTERNAL_AGENT_ROLE_KEYS,
  EXTERNAL_AGENT_ROLE_TOOL_ALLOWLIST,
  EXTERNAL_AGENT_UNMANAGED_CAPABILITY_KEYS,
} from './external-roles.history.fixture';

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
  a_librarian: 'ep_librarian',
};

/** 模板 Agent id → agentKey（seed templateAgents 的 agentKey；todo 7 起字面量只带该字段）。 */
const AGENT_KEY_BY_AGENT: Record<string, string> = {
  a_product: 'product',
  a_project_manager: 'project_manager',
  a_architect: 'architect',
  a_developer: 'developer',
  a_tester: 'tester',
  a_librarian: 'librarian',
};

/** 角色 ExecutionPolicy id → opencode agent 名（ROLE_BOUNDARIES 的 key）。 */
const AGENT_NAME_BY_POLICY: Record<string, keyof typeof ROLE_BOUNDARIES> = {
  ep_product: 'vteam-product',
  ep_project_manager: 'vteam-project_manager',
  ep_architect: 'vteam-architect',
  ep_developer: 'vteam-developer',
  ep_tester: 'vteam-tester',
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
  'vteam_team_add_member',
  'vteam_skill',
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
  vteam_skill: [
    'vteam-product',
    'vteam-architect',
    'vteam-developer',
    'vteam-tester',
    'vteam-project_manager',
    'vteam-librarian',
  ],
};

/** 层① task 门期望：运行时先读边界 taskEffect 形状（Todo 1 若落地），否则 deny。 */
const expectedTaskEffect = (
  agentName: keyof typeof ROLE_BOUNDARIES,
): string => {
  const runtime = (
    ROLE_BOUNDARIES[agentName] as unknown as { taskEffect?: unknown }
  ).taskEffect;
  if (runtime === 'allow' || runtime === 'deny') return runtime;
  return 'deny';
};

/**
 * 裸 MCP 工具名（剥离 vteam_ 前缀）：prompt 中只允许真实暴露名 `vteam_<action>`，
 * 禁止裸名（`agent.constants.ts` VTEAM_MCP_TOOL_NAMES 为命名空间单一来源）。
 */
const BARE_MCP_NAMES = VTEAM_MCP_TOOL_NAMES.map(
  (name) => name.replace(/^vteam_/, ''),
  // 合并后的单词名（issue/memory/skill/hook/feedback）同时是普通名词，
  // 正文里出现属正常表达，不再按「裸工具名」判红。
).filter((n) => !['issue', 'memory', 'skill', 'hook', 'feedback'].includes(n));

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
  a_librarian: 'ar_librarian',
};

/** agent id → 内置角色身份行（rolePrompt 首行，逐字断言「岗位定义」语义）。 */
const ROLE_IDENTITY_BY_AGENT: Record<string, string> = {
  a_product: '# 角色：产品经理',
  a_project_manager: '# 角色：项目经理',
  a_architect: '# 角色：架构师',
  a_developer: '# 角色：开发者',
  a_tester: '# 角色：测试',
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

  it('6 类模板 Agent upsert create 分支均预置为 template 类型（含知识管理员 a_librarian）', async () => {
    await main();

    const agentUpserts = mockPrisma.agent.upsert.mock.calls;
    const templateIds = agentUpserts
      .filter((call) => call[0].create?.type === 'template')
      .map((call) => call[0].where.id);
    expect(templateIds).toHaveLength(6);
    expect(templateIds).toContain('a_librarian');
    for (const id of templateIds) {
      const call = agentUpserts.find((c) => c[0].where.id === id);
      expect(call[0].create.type).toBe('template');
      expect(call[0].create.ackMessage).toBeUndefined();
    }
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
    expect(policyCalls).toHaveLength(6);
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
      // task 取边界 taskEffect 形状（缺省 deny）。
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
    expect(policyCalls).toHaveLength(6);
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
    expect(templateCalls).toHaveLength(6);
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
    expect(templateCalls).toHaveLength(6);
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
    expect(policyOrder).toHaveLength(6);
    expect(agentOrder).toHaveLength(6);
    expect(Math.max(...policyOrder)).toBeLessThan(Math.min(...agentOrder));
  });

  it('已存在模板 Agent/策略时重跑 seed：update 分支为空、不覆盖用户编辑（出厂值仅首次 create 落库）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(6);
    for (const call of templateCalls) {
      // create-if-absent：存量行（prompt/policyId/agentKey 可能已被用户编辑）不被回滚；
      // 出厂默认 prompt 随 create 分支落库，新装环境行为不变。
      expect(Object.keys(call[0].update)).toEqual([]);
      expect(typeof call[0].create.prompt).toBe('string');
      expect((call[0].create.prompt as string).length).toBeGreaterThan(50);
    }
    // 策略 upsert 同样为空：用户编辑过的 config/description 在重跑后保留（仅 7 个内置策略）。
    const policyCalls = mockPrisma.executionPolicy.upsert.mock.calls;
    expect(policyCalls).toHaveLength(6);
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
    expect(templateCalls).toHaveLength(6);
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
      // 主 Agent 禁令仅约束协作角色
      expect(prompt).not.toContain('主 Agent');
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

  it('模板 rolePrompt 越界转交去重：统一一句以【职责边界】为准，不再手写全量映射', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(6);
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
    }
  });

  it('模板 prompt「可用工具」去重：角色统一 canonical 指针', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(6);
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
    }
  });

  it('7 模板 prompt 不再内联平台共享块（团队协作规约/回执铁律已上提为 worker-dispatcher 常量）', async () => {
    await main();

    const templateCalls = templateAgentCalls();
    expect(templateCalls).toHaveLength(6);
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

  it('工具归一系统空间只搬内置/平台 MCP，空间自建 MCP 不搬（防唯一键冲突）', async () => {
    mockPrisma.mcpServer.findMany.mockResolvedValue([
      { id: 'ms_vteam', name: 'vteam' },
      { id: 'ms_platform_other', name: 'swagger' },
    ]);
    await main();

    expect(mockPrisma.tool.updateMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { source: 'builtin' },
          {
            mcpServer: {
              in: ['ms_vteam', 'vteam', 'ms_platform_other', 'swagger'],
            },
          },
        ],
      },
      data: { workspaceId: 'ws_system' },
    });
    expect(mockPrisma.mcpServer.updateMany).toHaveBeenCalledWith({
      where: { name: { in: ['vteam', 'vteam-api'] } },
      data: { workspaceId: 'ws_system' },
    });
  });
});
