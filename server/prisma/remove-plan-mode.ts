/**
 * 计划模式下线的存量数据清理（一次性维护脚本）。
 *
 * 迁移 `20261211100000_remove_plan_mode` 已删除 plans/plan_tasks 两表并清掉计划
 * 相关 MCP 工具与内置技能行；本脚本处理有外键依赖、需按顺序清理的实体：
 *
 *   1. ExecutionPolicy `ep_plan`（计划员岗位策略）
 *   2. TeamMember（席位）→ Member（成员）→ Agent `a_plan`
 *   3. AgentRole `ar_plan`；其他岗位 `default_agent_id` 指向 `a_plan` 的改绑 `a_developer`
 *
 * 幂等：每步按存在性判断，可重复执行。
 * **执行顺序**：必须在 `prisma migrate deploy` 之后、`seed` 之前运行（seed 按
 * 「团队+Agent+seq」查重，旧计划员席位不先删会占住 librarian 的席位序号）。
 * 用法：
 *   docker cp server/prisma/remove-plan-mode.ts vteam-compose-server:/app/prisma/
 *   docker exec vteam-compose-server npx ts-node prisma/remove-plan-mode.ts
 * 或本地（DATABASE_URL 指向目标库）：
 *   cd server && npx ts-node prisma/remove-plan-mode.ts
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main(): Promise<void> {
  const planAgents = await prisma.agent.findMany({
    where: { agentKey: 'plan' },
    select: { id: true },
  });
  const agentIds = planAgents.map((a) => a.id);
  console.log(`a_plan agent rows: ${agentIds.join(',') || '(none)'}`);

  // 1) 席位 / 成员（agent 维度；顺序：席位 → 成员）
  const teamMembers = agentIds.length
    ? await prisma.teamMember.findMany({
        where: { agentId: { in: agentIds } },
        select: { id: true },
      })
    : [];
  const teamMemberIds = teamMembers.map((m) => m.id);

  // 会话 / 实例若仍绑定这些席位，先解绑任务并删除会话（本地/测试环境残留）。
  if (teamMemberIds.length) {
    await prisma.session.deleteMany({
      where: { teamMemberId: { in: teamMemberIds } },
    });
    await prisma.teamMember.deleteMany({ where: { id: { in: teamMemberIds } } });
    console.log(`deleted team_members: ${teamMemberIds.length}`);
  }

  const members = agentIds.length
    ? await prisma.member.findMany({
        where: { agentId: { in: agentIds } },
        select: { id: true },
      })
    : [];
  const memberIds = members.map((m) => m.id);
  if (memberIds.length) {
    await prisma.session.deleteMany({ where: { memberId: { in: memberIds } } });
    await prisma.member.deleteMany({ where: { id: { in: memberIds } } });
    console.log(`deleted members: ${memberIds.length}`);
  }

  // 2) 岗位默认 Agent 改绑，再删 ar_plan
  if (agentIds.length) {
    const dev = await prisma.agent.findFirst({
      where: { agentKey: 'developer' },
      select: { id: true },
    });
    if (dev) {
      const updated = await prisma.agentRole.updateMany({
        where: { defaultAgentId: { in: agentIds } },
        data: { defaultAgentId: dev.id },
      });
      console.log(`rebound agent_roles default agent: ${updated.count}`);
    }
  }
  const planRoles = await prisma.agentRole.findMany({
    where: { key: 'plan' },
    select: { id: true },
  });
  if (planRoles.length) {
    const planRoleIds = planRoles.map((r) => r.id);
    // 席位/成员的岗位引用先改绑开发者岗，否则 RESTRICT 外键会拒绝删除。
    const devRole = await prisma.agentRole.findFirst({
      where: { key: 'developer' },
      select: { id: true },
    });
    if (devRole) {
      await prisma.member.updateMany({
        where: { defaultRoleId: { in: planRoleIds } },
        data: { defaultRoleId: devRole.id },
      });
      await prisma.teamMember.updateMany({
        where: { roleId: { in: planRoleIds } },
        data: { roleId: devRole.id },
      });
    }
    await prisma.agentRole.deleteMany({ where: { id: { in: planRoleIds } } });
    console.log(`deleted agent_roles(plan): ${planRoles.length}`);
  }

  // 3) 策略与 Agent
  const ep = await prisma.executionPolicy.deleteMany({ where: { id: 'ep_plan' } });
  console.log(`deleted execution_policies ep_plan: ${ep.count}`);
  if (agentIds.length) {
    const agents = await prisma.agent.deleteMany({
      where: { id: { in: agentIds } },
    });
    console.log(`deleted agents: ${agents.count}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
