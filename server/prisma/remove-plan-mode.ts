/**
 * 计划模式下线的存量数据清理（一次性维护脚本）。
 *
 * 迁移 `20261211100000_remove_plan_mode` 已删除 plans/plan_tasks 两表并清掉计划
 * 相关 MCP 工具与内置技能行；本脚本处理有外键依赖、需按顺序清理的实体：
 *
 *   1. 计划员私聊频道 + 其中的消息
 *   2. 计划员的任务组实例（task_group_instances）
 *   3. 计划员会话（sessions）
 *   4. 计划员席位（team_members）→ 成员（members）及其附属表
 *   5. 产出物作者改绑开发者 Agent（保留产出物本身）
 *   6. 岗位默认 Agent / 成员岗位引用改绑开发者岗，再删 ar_plan
 *   7. 删除 ep_plan
 *   8. 清理 a_plan 的边缘引用与剩余消息，再删除 Agent
 *
 * 幂等：每步按存在性判断，可重复执行。
 * **执行顺序**：必须在 `prisma migrate deploy` 之后、`seed` 之前运行。
 *
 * 用法：
 *   docker exec -e DATABASE_URL=... <server> node dist/prisma/remove-plan-mode.js
 * 或本地：
 *   cd server && DATABASE_URL=... npx ts-node prisma/remove-plan-mode.ts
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

  const planRoles = await prisma.agentRole.findMany({
    where: { key: 'plan' },
    select: { id: true },
  });
  const planRoleIds = planRoles.map((r) => r.id);

  const seats = agentIds.length
    ? await prisma.teamMember.findMany({
        where: { agentId: { in: agentIds } },
        select: { id: true, teamId: true },
      })
    : [];
  const seatIds = seats.map((s) => s.id);

  const members = agentIds.length
    ? await prisma.member.findMany({
        where: { agentId: { in: agentIds } },
        select: { id: true },
      })
    : [];
  const memberIds = members.map((m) => m.id);

  const developer = await prisma.agent.findFirst({
    where: { agentKey: 'developer' },
    select: { id: true },
  });
  const developerRole = await prisma.agentRole.findFirst({
    where: { key: 'developer' },
    select: { id: true },
  });

  // 1) 计划员私聊频道 + 消息（频道 FK 会挡住席位/成员删除）
  const channels =
    seatIds.length || memberIds.length || agentIds.length
      ? await prisma.chatChannel.findMany({
          where: {
            OR: [
              ...(seatIds.length ? [{ teamMemberId: { in: seatIds } }] : []),
              ...(memberIds.length ? [{ memberId: { in: memberIds } }] : []),
              ...(agentIds.length ? [{ agentId: { in: agentIds } }] : []),
            ],
          },
          select: { id: true },
        })
      : [];
  const channelIds = channels.map((c) => c.id);
  if (channelIds.length) {
    const deletedMessages = await prisma.message.deleteMany({
      where: { channelId: { in: channelIds } },
    });
    await prisma.chatChannel.deleteMany({ where: { id: { in: channelIds } } });
    console.log(
      `deleted chat_channels: ${channelIds.length}（含消息 ${deletedMessages.count}）`,
    );
  }

  // 2) 任务组实例
  if (seatIds.length) {
    const tgi = await prisma.taskGroupInstance.deleteMany({
      where: { teamMemberId: { in: seatIds } },
    });
    console.log(`deleted task_group_instances: ${tgi.count}`);
  }

  // 3) 会话
  if (seatIds.length || memberIds.length || agentIds.length) {
    const sessions = await prisma.session.deleteMany({
      where: {
        OR: [
          ...(seatIds.length ? [{ teamMemberId: { in: seatIds } }] : []),
          ...(memberIds.length ? [{ memberId: { in: memberIds } }] : []),
          ...(agentIds.length ? [{ agentId: { in: agentIds } }] : []),
        ],
      },
    });
    console.log(`deleted sessions: ${sessions.count}`);
  }

  // 4) 席位 → 成员
  if (seatIds.length) {
    const deleted = await prisma.teamMember.deleteMany({
      where: { id: { in: seatIds } },
    });
    console.log(`deleted team_members: ${deleted.count}`);
  }
  if (memberIds.length) {
    await prisma.memberMessageChannel.deleteMany({
      where: { memberId: { in: memberIds } },
    });
    await prisma.memberNotificationChannel.deleteMany({
      where: { memberId: { in: memberIds } },
    });
    const deleted = await prisma.member.deleteMany({
      where: { id: { in: memberIds } },
    });
    console.log(`deleted members: ${deleted.count}`);
  }

  // 5) 产出物作者改绑开发者（保留产出物）
  if (agentIds.length && developer) {
    const arts = await prisma.artifactVersion.updateMany({
      where: { authorAgentId: { in: agentIds } },
      data: { authorAgentId: developer.id },
    });
    console.log(`rebound artifact_versions author: ${arts.count}`);
  }

  // 6) 岗位引用改绑开发者
  if (agentIds.length && developer) {
    const updated = await prisma.agentRole.updateMany({
      where: { defaultAgentId: { in: agentIds } },
      data: { defaultAgentId: developer.id },
    });
    console.log(`rebound agent_roles default agent: ${updated.count}`);
  }
  if (planRoleIds.length && developerRole) {
    await prisma.member.updateMany({
      where: { defaultRoleId: { in: planRoleIds } },
      data: { defaultRoleId: developerRole.id },
    });
    await prisma.teamMember.updateMany({
      where: { roleId: { in: planRoleIds } },
      data: { roleId: developerRole.id },
    });
    const deleted = await prisma.agentRole.deleteMany({
      where: { id: { in: planRoleIds } },
    });
    console.log(`deleted agent_roles(plan): ${deleted.count}`);
  }

  // 7) 执行策略
  const ep = await prisma.executionPolicy.deleteMany({
    where: { id: 'ep_plan' },
  });
  console.log(`deleted execution_policies ep_plan: ${ep.count}`);

  // 7.5) 旧版 MCP 计划工具（taskscontroller_*plan* / vteam_plan_*）遗留清理
  const planToolNames = [
    'vteam_plan_complete',
    'vteam_plan_finalize',
    'vteam_plan_confirm',
    'vteam_todo',
    'taskscontroller_getplan',
    'taskscontroller_listplandocs',
    'taskscontroller_listplansteps',
    'taskscontroller_uploadplandoc',
    'taskscontroller_confirmplan',
    'taskscontroller_completeplan',
  ];
  const planTools = await prisma.tool.findMany({
    where: { name: { in: planToolNames } },
    select: { id: true },
  });
  if (planTools.length) {
    const toolIds = planTools.map((t) => t.id);
    const deletedTools = await prisma.tool.deleteMany({
      where: { id: { in: toolIds } },
    });
    console.log(`deleted legacy plan tools: ${deletedTools.count}`);
  }

  // 8) Agent：先清边缘引用与剩余消息，再删除
  if (agentIds.length) {
    await prisma.agentSkill.deleteMany({
      where: { agentId: { in: agentIds } },
    });
    if (developer) {
      await prisma.issue.updateMany({
        where: { assigneeAgentId: { in: agentIds } },
        data: { assigneeAgentId: developer.id },
      });
      await prisma.issue.updateMany({
        where: { creatorAgentId: { in: agentIds } },
        data: { creatorAgentId: developer.id },
      });
      await prisma.agent.updateMany({
        where: { baseAgentId: { in: agentIds } },
        data: { baseAgentId: developer.id },
      });
    }
    const messages = await prisma.message.deleteMany({
      where: { senderId: { in: agentIds } },
    });
    console.log(`deleted plan agent messages: ${messages.count}`);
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
