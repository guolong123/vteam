import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  CHANNEL_TYPE,
  EVENT_TYPES,
  MESSAGE_STATUS,
  SENDER_TYPE,
} from '../common/constants/event.constants';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { roleKeyOf, roleLabelOf } from '../common/agent-role-label';
import { TASK_STATUS } from '../common/constants/task.constants';
import { IdGeneratorService } from '../common/id-generator';
import { resyncIdPrefix } from '../common/id-resync';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext } from '../common/tenant/tenant-context';
import { RealtimeService } from '../realtime/realtime.service';
import { sanitizeWorkDirName } from '../tasks/work-dir.util';
import { WorkerClient } from '../workers/worker.client';
import { WorkersService } from '../workers/workers.service';
import { CreateTeamDto } from './dto/create-team.dto';
import { QueryTeamsDto } from './dto/query-teams.dto';
import { UpdateTeamDto } from './dto/update-team.dto';
import { AddMemberDto, UpdateMemberDto } from './dto/add-member.dto';
import { isMemberSessionScope } from '../workers/session-scope';
import { tenantUniqueWhere } from '../common/tenant/tenant-unique';
import { isPlatformAdminByUserId } from '../users/admin-permission';

/** 从模型 capabilities JSON 解析上下文窗口大小（limit.context）。 */
function parseContextLimit(capabilities: unknown): number | null {
  if (
    !capabilities ||
    typeof capabilities !== 'object' ||
    Array.isArray(capabilities)
  ) {
    return null;
  }
  const limit = (capabilities as Record<string, unknown>).limit;
  if (!limit || typeof limit !== 'object' || Array.isArray(limit)) return null;
  const context = Number((limit as Record<string, unknown>).context);
  return Number.isFinite(context) && context > 0 ? Math.floor(context) : null;
}

/** 归一 Session.backgroundTasks JSON（供团队 DTO 的 sessionStatus 投影）。 */
function parseBackgroundTasks(raw: unknown): Array<{
  id: string;
  command: string;
  status: string;
  pid?: number;
  startedAt?: string;
}> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{
    id: string;
    command: string;
    status: string;
    pid?: number;
    startedAt?: string;
  }> = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    if (!id) continue;
    const status =
      typeof rec.status === 'string' && rec.status ? rec.status : 'running';
    if (status !== 'running') continue;
    const task: (typeof out)[number] = {
      id,
      command: typeof rec.command === 'string' ? rec.command : '',
      status,
    };
    if (typeof rec.pid === 'number' && Number.isFinite(rec.pid))
      task.pid = rec.pid;
    if (typeof rec.startedAt === 'string' && rec.startedAt)
      task.startedAt = rec.startedAt;
    out.push(task);
    if (out.length >= 50) break;
  }
  return out;
}

const ID_PREFIX = {
  team: 'tm',
  teamMember: 'tmm',
  teamUserMember: 'tum',
  // teamQueue='tq' 为历史前缀记录保留；队列退役后无新 tq_ 行产生。
  teamQueue: 'tq',
  channel: 'c',
  message: 'm',
  member: 'mbr',
} as const;

const TEAM_ERRORS = {
  TEAM_NOT_FOUND: 'TEAM_NOT_FOUND',
  TEAM_NAME_CONFLICT: 'TEAM_NAME_CONFLICT',
  TEAM_TASK_RUNNING: 'TEAM_TASK_RUNNING',
  AGENT_NOT_FOUND: 'AGENT_NOT_FOUND',
  ROLE_NOT_FOUND: 'ROLE_NOT_FOUND',
  ROLE_DEFAULT_AGENT_MISSING: 'ROLE_DEFAULT_AGENT_MISSING',
  MEMBER_AGENT_REQUIRED: 'MEMBER_AGENT_REQUIRED',
  MEMBER_ROLE_REQUIRED: 'MEMBER_ROLE_REQUIRED',
  MEMBER_NOT_FOUND: 'MEMBER_NOT_FOUND',
  /** 同一成员在同一团队只允许一个席位（D3） */
  MEMBER_ALREADY_IN_TEAM: 'MEMBER_ALREADY_IN_TEAM',
  /** 成员已停用，不可加入新群 */
  MEMBER_DISABLED: 'MEMBER_DISABLED',
  /** 内联新建成员名重复 */
  MEMBER_NAME_CONFLICT: 'MEMBER_NAME_CONFLICT',
  /** memberId 与 newMember 同时给出 */
  MEMBER_SELECTION_CONFLICT: 'MEMBER_SELECTION_CONFLICT',
  /**
   * 移除成员兜底：事务内已把 sessions / chat_channels / task_group_instances 的
   * `team_member_id` 与 `teams.main_agent_member_id` 全部解绑，理论上 `teamMember.delete`
   * 不会再撞 RESTRICT；仍撞（未来新增 RESTRICT 关联表）⇒ 409 业务码，绝不裸 500。
   */
  MEMBER_HAS_HISTORY: 'MEMBER_HAS_HISTORY',
  /** 团队用户成员不能清空（至少一个用户 / 一个 owner） */
  LAST_USER_MEMBER: 'LAST_USER_MEMBER',
  LAST_OWNER: 'LAST_OWNER',
  ROLE_INSUFFICIENT: 'ROLE_INSUFFICIENT',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_ALREADY_MEMBER: 'USER_ALREADY_MEMBER',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  /** 团队设置并发上限（D1）：maxConcurrentTasks 非正整数且非 null → 400。 */
  TEAM_PARALLEL_LIMIT_INVALID: 'TEAM_PARALLEL_LIMIT_INVALID',
  /**
   * @deprecated 已随队列退役（parallel-tasks 计计划 D3）：排队端点已移除，不再抛出；
   * 保留导出仅为兼容历史读取。
   */
  TASK_NOT_QUEUED: 'TASK_NOT_QUEUED',
  /** @deprecated 已随队列退役：enqueueQueue 已移除，不再抛出；保留导出仅为兼容历史读取。 */
  TASK_NOT_PENDING: 'TASK_NOT_PENDING',
  /** @deprecated 已随队列退役：cancelQueue 已移除，不再抛出；保留导出仅为兼容历史读取。 */
  QUEUE_ENTRY_NOT_FOUND: 'QUEUE_ENTRY_NOT_FOUND',
  MAIN_AGENT_NOT_MEMBER: 'MAIN_AGENT_NOT_MEMBER',
  MAIN_AGENT_REQUIRED: 'MAIN_AGENT_REQUIRED',
} as const;

/**
 * FK 违规识别：Prisma 已知错误码 `P2003`，或驱动原文 `Foreign key constraint violated`
 * （RESTRICT/NO ACTION 拒绝删除时的裸消息形态）。命中 ⇒ 调用方映射为业务 409，绝不裸 500。
 */
function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  if (e?.code === 'P2003') return true;
  return (
    typeof e?.message === 'string' &&
    e.message.includes('Foreign key constraint violated')
  );
}

/**
 * 建群/加成员的"成员选择计划"（D17）。
 * - legacy：旧 roleId/agentId 形状，不产生 Member（member_id 保持 NULL，回填脚本兜底）
 * - existing：引用成员库成员（memberId）
 * - new：内联新建 Member（事务内创建，再建席位）
 */
interface TeamMemberPlan {
  memberId: string | null;
  createMember: boolean;
  newMember?: {
    name: string;
    roleId: string;
    agentId?: string;
    defaultModelId?: string;
    preferredWorkerId?: string;
    privateWorkDir?: string;
    description?: string;
  };
  agentId: string;
  roleId: string | null;
  role: { key: string; name: string } | null;
  alias?: string;
  workDir?: string;
  memberName?: string;
}

@Injectable()
export class TeamsService implements OnModuleInit {
  private readonly logger = new Logger(TeamsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly realtime: RealtimeService,
    private readonly workerClient: WorkerClient,
    private readonly workersService: WorkersService,
  ) {}

  /** 进程启动：按库内各前缀纯数字序号最大值对齐 id 生成器（resyncIdPrefix 跳过 tum_admin_seed 等非数字 id，防主键冲突）。 */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.team, ID_PREFIX.team, this.idGen);
    await resyncIdPrefix(
      this.prisma.teamMember,
      ID_PREFIX.teamMember,
      this.idGen,
    );
    await resyncIdPrefix(
      (this.prisma as any).teamUserMember,
      ID_PREFIX.teamUserMember,
      this.idGen,
    );
  }

  /**
   * 旧「roleId/agentId」建席位路径的兼容：席位必须同时有平台成员，否则成员库看不到。
   * 用「席位别名（团队名）」做默认名，重名自动加序号；解析不到岗位时返回 null（保持旧行为）。
   */
  private async autoCreateMemberForSeat(
    tx: any,
    opts: {
      baseName: string;
      roleId: string | null;
      agentId: string;
      createdBy: string;
    },
  ): Promise<string | null> {
    // 单测/裁剪事务客户端没有 member/agentRole 模型时保持旧行为（返回 null 不绑定）。
    if (
      typeof tx?.member?.findFirst !== 'function' &&
      typeof tx?.member?.findUnique !== 'function'
    ) {
      return null;
    }
    if (typeof tx?.agentRole?.findFirst !== 'function') {
      return null;
    }
    let roleId = opts.roleId;
    if (!roleId) {
      const role = await tx.agentRole.findFirst({
        where: { defaultAgentId: opts.agentId },
        select: { id: true },
      });
      roleId = role?.id ?? null;
    }
    if (!roleId) return null;
    const base = opts.baseName.trim().slice(0, 50) || '成员';
    let name = base;
    let n = 2;
    // 多工作空间后 Member 唯一键是 (workspaceId, name)，不能再 findUnique({name})；
    // 这里按当前空间查重（无租户上下文时（单测/seed）退化为全局查重）。
    const ctx = getTenantContext();
    const workspaceId = ctx?.workspaceId;
    while (
      await (typeof tx.member.findFirst === 'function'
        ? tx.member.findFirst({
            where: { name, ...(workspaceId ? { workspaceId } : {}) },
            select: { id: true },
          })
        : tx.member.findUnique({ where: { name }, select: { id: true } }))
    ) {
      name = `${base}-${n++}`.slice(0, 64);
    }
    const id = await this.idGen.nextId(ID_PREFIX.member);
    try {
      await tx.member.create({
        data: {
          id,
          name,
          defaultRoleId: roleId,
          agentId: opts.agentId,
          status: 'active',
          createdBy: opts.createdBy,
        },
      });
    } catch (err) {
      this.rethrowMemberNameConflict(err, name);
    }
    return id;
  }

  async create(userId: string, dto: CreateTeamDto) {
    const name = dto.name?.trim();
    if (!name) {
      throw new BadRequestException('团队名称不能为空');
    }
    const existing = await this.prisma.team.findUnique({
      where: tenantUniqueWhere('Team', { name }),
    });
    if (existing) {
      throw new ConflictException({
        code: TEAM_ERRORS.TEAM_NAME_CONFLICT,
        message: `团队名称 ${name} 已存在`,
      });
    }
    // 创建团队必须指定主 Agent（防止无主成员团队出现静默回退/权限语义不一致）
    const mainAgentRawCheck = (dto as any).mainAgentMemberId;
    if (
      mainAgentRawCheck === undefined ||
      mainAgentRawCheck === null ||
      String(mainAgentRawCheck).trim() === ''
    ) {
      throw new BadRequestException({
        code: TEAM_ERRORS.MAIN_AGENT_REQUIRED,
        message: '创建团队必须设置主 Agent（mainAgentMemberId）',
      });
    }
    const members = dto.members ?? [];
    // 成员 agent 绑定解析（roleId 预填 / 显式 agentId 优先，见 resolveMemberBinding）
    // 在事务前完成：快速失败，且解析结果直接进入事务循环，避免事务内重复查询 AgentRole。
    const memberPlans = await Promise.all(
      members.map((m) => this.resolveMemberSelection(m)),
    );

    const teamId = await this.idGen.nextId(ID_PREFIX.team);

    const team = await this.prisma.$transaction(async (tx) => {
      const created = await tx.team.create({
        data: {
          id: teamId,
          name,
          description: dto.description?.trim() || null,
          reuseSession: dto.reuseSession ?? true,
          createdBy: userId,
          version: 0,
        },
      });

      const createdMemberIds: string[] = [];
      const createdMembersMeta: Array<{
        id: string;
        agentId: string;
        seq: number;
        memberId: string | null;
      }> = [];
      for (const plan of memberPlans) {
        const agent = await tx.agent.findUnique({
          where: { id: plan.agentId },
          select: { id: true, name: true },
        });
        if (!agent) {
          throw new NotFoundException({
            code: TEAM_ERRORS.AGENT_NOT_FOUND,
            message: `Agent ${plan.agentId} 不存在`,
          });
        }
        // 内联新建成员（D17）：Member + 席位同一事务；任何失败整体回滚。
        let platformMemberId = plan.memberId;
        if (plan.createMember && plan.newMember) {
          const name = plan.newMember.name?.trim();
          if (!name) {
            throw new BadRequestException({
              code: TEAM_ERRORS.MEMBER_NAME_CONFLICT,
              message: '内联新建成员必须提供名称',
            });
          }
          platformMemberId = await this.idGen.nextId(ID_PREFIX.member);
          try {
            await tx.member.create({
              data: {
                id: platformMemberId,
                name,
                defaultRoleId: plan.roleId as string,
                agentId: plan.agentId,
                defaultModelId: plan.newMember.defaultModelId ?? null,
                preferredWorkerId: plan.newMember.preferredWorkerId ?? null,
                privateWorkDir: plan.newMember.privateWorkDir?.trim() || null,
                status: 'active',
                description: plan.newMember.description?.trim() || null,
                createdBy: userId,
              },
            });
          } catch (err) {
            this.rethrowMemberNameConflict(err, name);
          }
        }
        if (platformMemberId) {
          const dup = await tx.teamMember.findFirst({
            where: { teamId, memberId: platformMemberId },
            select: { id: true },
          });
          if (dup) {
            throw new ConflictException({
              code: TEAM_ERRORS.MEMBER_ALREADY_IN_TEAM,
              message: '该成员已在团队中',
            });
          }
        }
        const seq = await this.nextSeqForUpdate(tx, teamId, plan.agentId);
        const alias =
          plan.alias?.trim() ||
          plan.memberName?.trim() ||
          this.defaultAlias(agent, seq, plan.role);
        const workDir = plan.workDir?.trim() || this.defaultWorkDir(agent, seq);
        // 旧 roleId/agentId 路径：自动补平台成员并绑定，避免建群后成员库看不到。
        if (!platformMemberId) {
          platformMemberId = await this.autoCreateMemberForSeat(tx, {
            baseName: `${alias}（${name}）`,
            roleId: plan.roleId ?? null,
            agentId: plan.agentId,
            createdBy: userId,
          });
        }
        const seatId = await this.idGen.nextId(ID_PREFIX.teamMember);
        await tx.teamMember.create({
          data: {
            id: seatId,
            teamId,
            memberId: platformMemberId ?? null,
            agentId: plan.agentId,
            roleId: plan.roleId ?? null,
            alias,
            seq,
            workDir,
          },
        });
        createdMemberIds.push(seatId);
        createdMembersMeta.push({
          id: seatId,
          agentId: plan.agentId,
          seq,
          memberId: platformMemberId,
        });
      }

      const mainAgentRaw = (dto as any).mainAgentMemberId;
      if (
        mainAgentRaw !== undefined &&
        mainAgentRaw !== null &&
        String(mainAgentRaw).trim() !== ''
      ) {
        const raw = String(mainAgentRaw).trim();
        let resolvedId: string | null = null;
        if (createdMemberIds.includes(raw)) {
          resolvedId = raw;
        } else if (createdMembersMeta.some((m) => m.memberId === raw)) {
          resolvedId =
            createdMembersMeta.find((m) => m.memberId === raw)?.id ?? null;
        } else if (/^\d+$/.test(raw)) {
          const idx = parseInt(raw, 10);
          if (idx >= 0 && idx < createdMemberIds.length) {
            resolvedId = createdMemberIds[idx];
          }
        } else {
          const found = createdMembersMeta.find((m) => m.agentId === raw);
          if (found) resolvedId = found.id;
          if (!resolvedId && raw.includes(':')) {
            const [aid, seqStr] = raw.split(':');
            const seq = parseInt(seqStr, 10);
            const found2 = createdMembersMeta.find(
              (m) => m.agentId === aid && m.seq === seq,
            );
            if (found2) resolvedId = found2.id;
          }
        }
        if (!resolvedId) {
          throw new BadRequestException({
            code: TEAM_ERRORS.MAIN_AGENT_NOT_MEMBER,
            message: '主 Agent 必须是团队成员',
          });
        }
        await tx.team.update({
          where: { id: teamId },
          data: { mainAgentMemberId: resolvedId },
        });
      }

      // 建团队即写入创建者 owner 成员行（team_user_members；与 team 创建同事务）
      await tx.teamUserMember.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.teamUserMember),
          teamId,
          userId,
          role: 'owner',
          joinedAt: new Date(),
        },
      });

      // 空间 owner/admin 默认加入团队：否则普通用户建的团队对管理员不可见
      // （团队可见性按 team_user_members 过滤），管理员无法协助加人/管理。
      const createdWorkspaceId = (created as { workspaceId?: string })
        ?.workspaceId;
      const workspaceMemberModel = (tx as any).workspaceMember;
      if (
        createdWorkspaceId &&
        typeof workspaceMemberModel?.findMany === 'function'
      ) {
        const admins = (await workspaceMemberModel.findMany({
          where: {
            workspaceId: createdWorkspaceId,
            role: { in: ['owner', 'admin'] },
          },
          select: { userId: true, role: true },
        })) as Array<{ userId?: string; role?: string }>;
        for (const adminRow of admins ?? []) {
          const adminUserId = adminRow?.userId;
          if (!adminUserId || adminUserId === userId) continue;
          await tx.teamUserMember.create({
            data: {
              id: await this.idGen.nextId(ID_PREFIX.teamUserMember),
              teamId,
              userId: adminUserId,
              role: adminRow.role === 'owner' ? 'owner' : 'admin',
              joinedAt: new Date(),
            },
          });
        }
      }

      // 建团队即建群聊频道（D11：一团队一群，与团队同事务；失败整体回滚，不再依赖懒创建兜底）。
      await tx.chatChannel.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.channel),
          type: CHANNEL_TYPE.team_group,
          teamId,
          taskId: null,
        } as any,
      });

      return created;
    });

    const full = await this.findOne(teamId);
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'create', name },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CREATED,
      { teamId, name },
      { type: 'team', id: teamId },
    );
    return full;
  }

  /**
   * 团队列表（09 篇 §3.3：**调用者所属团队列表**，`[team]` 成员仅见已加入）。
   *
   * 可见性口径必须与 `GET /conversations` 一致（37 篇 §5.3 / D7）：
   * 两者都按 `team_user_members` 过滤。此前这里只按租户（workspace）过滤，
   * 导致「团队页能看到全部团队、会话页却 0 条」的割裂
   * （2026-11-25 线上：默认空间的普通用户 guolong/hm 没有任何 team_user_members 行，
   *  团队列表 9 条、会话列表 0 条）。
   *
   * 平台管理员（r_admin）保留全空间可见：他们要管理所有团队，且 `POST /teams`
   * 建团队时创建者会被写入 team_user_members，普通用户天然只看自己加入的。
   */
  /**
   * 解析「该用户可见的团队 id 集合」。
   *
   * - 返回 `null` → **不做成员过滤**（平台管理员，或无法判定用户身份的单测/内部调用）；
   * - 返回数组（可能为空）→ 只允许这些团队。
   *
   * 与 `ConversationsService.list` 同一口径（`team_user_members` + 当前空间），
   * 避免「团队页有、会话页没有」的割裂。
   */
  private async resolveVisibleTeamIds(
    userId?: string,
  ): Promise<string[] | null> {
    if (!userId) {
      return null;
    }
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { roleId: true },
      });
      // 平台管理员：全空间可见（管理诉求），不做成员过滤。
      if (!user || user.roleId === 'r_admin') {
        return null;
      }
      const ctx = getTenantContext();
      const workspaceId = ctx?.workspaceId;
      const rows = await (this.prisma as any).teamUserMember.findMany({
        where: {
          userId,
          ...(workspaceId ? { team: { workspaceId } } : {}),
        },
        select: { teamId: true },
      });
      return [
        ...new Set((rows ?? []).map((r: any) => r.teamId).filter(Boolean)),
      ] as string[];
    } catch (err) {
      // fail-open：可见性解析失败不阻断列表（最坏是回到旧行为，而不是 500）。
      this.logger.warn(
        `团队可见性解析失败 user=${userId}（fail-open 不过滤）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  async findAll(query: QueryTeamsDto, userId?: string) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where: any = {};
    if (query.name?.trim()) {
      where.name = { contains: query.name.trim() };
    }
    // 成员可见性：非管理员只看自己加入的团队（与 /conversations 同口径）。
    const visibleTeamIds = await this.resolveVisibleTeamIds(userId);
    if (visibleTeamIds !== null) {
      where.id = { in: visibleTeamIds };
    }
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.team.count({ where }),
      this.prisma.team.findMany({
        where,
        include: {
          members: {
            include: {
              agent: { select: { id: true, name: true } },
              role: { select: { key: true, name: true } },
              member: {
                select: {
                  id: true,
                  name: true,
                  status: true,
                  agentId: true,
                  defaultRoleId: true,
                },
              },
            },
            orderBy: [{ seq: 'asc' }, { id: 'asc' }],
          },
          userMembers: {
            orderBy: { joinedAt: 'asc' },
            include: {
              user: {
                select: {
                  id: true,
                  username: true,
                  displayName: true,
                  enabled: true,
                },
              },
            },
          },
          currentTask: { select: { id: true, title: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const activeCounts = await this.activeTaskCounts(rows);
    // 团队群聊最近活动时间（单次 groupBy 批量取回，与 activeTaskCounts 同形 ⇒ 无 N+1）。
    const lastActivity = await this.lastActivityByTeam(rows);
    // 成员「当前运行节点」：整页团队一次性查会话（每页 1 次查询，不按团队/成员循环查库）。
    const currentWorkerMap = await this.currentWorkerByMember(
      rows.map((t) => t.id),
    );
    // 席级会话运行状态（黄点/绿点数据源）：不依赖 memberId，老席位同样覆盖。
    const sessionStatusMap = await this.sessionStatusBySeat(
      rows.map((t) => t.id),
    );
    return {
      items: rows.map((t) =>
        this.toTeamDto(
          t,
          activeCounts.get(t.id) ?? 0,
          lastActivity.get(t.id) ?? null,
          currentWorkerMap,
          sessionStatusMap,
        ),
      ),
      total,
      page,
      pageSize,
    };
  }

  /** 团队活跃任务计数（in_progress + blocked；pending_review 不计，与 start 占用口径一致）。 */
  private async activeTaskCounts(
    teams: { id: string }[],
  ): Promise<Map<string, number>> {
    if (teams.length === 0) return new Map();
    const grouped = await this.prisma.task.groupBy({
      by: ['teamId'],
      where: {
        teamId: { in: teams.map((t) => t.id) },
        status: { in: [TASK_STATUS.in_progress, TASK_STATUS.blocked] },
      },
      _count: { _all: true },
    });
    return new Map(
      grouped
        .filter((g): g is typeof g & { teamId: string } => g.teamId != null)
        .map((g) => [g.teamId, g._count._all]),
    );
  }

  /**
   * 团队最近活动时间（团队群聊会话 last_activity_at 的最大值）。
   * =============================================
   * 口径：**只取 team-mode 会话**（teamId 非空 + taskId 为空）——即「按团队复用、切任务不切群」
   * 的常驻群聊会话，每团队成员一行（uk_sessions_team_member = teamId|teamMemberId）。
   * ⇒ 口径选择：需求问的是「这个团队的对话最近被聊过没有」⇒ 取常驻群聊会话的最大活动时间；
   *   而不是「该团队所有会话」——后者会把单次任务执行会话的活动混进对话活跃度，
   *   让「在跑任务但没人说话」的团队挤到最前 ⇒ 排序答非所问。
   * ⇒ 无会话 / lastActivityAt 为 NULL ⇒ map 里没有该团队 ⇒ DTO 输出 null（前端排最后）。
   * 形状对齐 activeTaskCounts：一次 groupBy 批量取回，无 N+1。
   */
  private async lastActivityByTeam(
    teams: { id: string }[],
  ): Promise<Map<string, Date>> {
    if (teams.length === 0) return new Map();
    const grouped = await this.prisma.session.groupBy({
      by: ['teamId'],
      where: {
        teamId: { in: teams.map((t) => t.id) },
        taskId: null,
      },
      _max: { lastActivityAt: true },
    });
    const result = new Map<string, Date>();
    for (const g of grouped) {
      const at = g._max.lastActivityAt;
      if (g.teamId == null || at == null) continue;
      result.set(g.teamId, at);
    }
    return result;
  }

  async findOne(id: string) {
    const team = await this.prisma.team.findUnique({
      where: { id },
      include: {
        members: {
          include: {
            agent: { select: { id: true, name: true } },
            role: { select: { key: true, name: true } },
            member: {
              select: {
                id: true,
                name: true,
                status: true,
                agentId: true,
                defaultRoleId: true,
              },
            },
          },
          orderBy: [{ agentId: 'asc' }, { seq: 'asc' }],
        },
        userMembers: {
          orderBy: { joinedAt: 'asc' },
          include: {
            user: {
              select: {
                id: true,
                username: true,
                displayName: true,
                enabled: true,
              },
            },
          },
        },
        currentTask: { select: { id: true, title: true, status: true } },
      },
    });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const activeCounts = await this.activeTaskCounts([team]);
    // 成员「当前运行节点」：团队会话行（Session.taskId 为空）的 workerId。
    const currentWorkerMap = await this.currentWorkerByMember([team.id]);
    const sessionStatusMap = await this.sessionStatusBySeat([team.id]);
    return this.toTeamDto(
      team,
      activeCounts.get(id) ?? 0,
      null,
      currentWorkerMap,
      sessionStatusMap,
    );
  }

  async update(id: string, dto: UpdateTeamDto) {
    const team = await this.prisma.team.findUnique({ where: { id } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const data: any = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('团队名称不能为空');
      if (name !== team.name) {
        const dup = await this.prisma.team.findUnique({
          where: tenantUniqueWhere('Team', { name }),
        });
        if (dup) {
          throw new ConflictException({
            code: TEAM_ERRORS.TEAM_NAME_CONFLICT,
            message: `团队名称 ${name} 已存在`,
          });
        }
        data.name = name;
      }
    }
    if (dto.description !== undefined) {
      data.description = dto.description?.trim() || null;
    }
    if (dto.reuseSession !== undefined) {
      data.reuseSession = dto.reuseSession;
    }
    if (dto.managedMode !== undefined) {
      data.managedMode = dto.managedMode;
    }
    // 弱校验：与下方 mainAgentMemberId 的存在性校验（:352-368）故意分歧——
    // worker 是软引用，其可用性（在线/离线/容量/模型）是运行期事实，纯配置操作不应
    // 被节点状态阻断；置顶不可用时由分派期 warn 收敛（见 workers.assignWorker 的
    // preferredWorkerId 置顶分支），并回退自动调度。
    if (dto.preferredWorkerId !== undefined) {
      data.preferredWorkerId = dto.preferredWorkerId?.trim() || null;
    }
    if (dto.defaultModelId !== undefined) {
      data.defaultModelId = dto.defaultModelId?.trim() || null;
    }
    // 并发上限（D1）：null = 不限；正整数 = 活跃占用（in_progress+blocked）上限。
    if (dto.maxConcurrentTasks !== undefined) {
      const max = dto.maxConcurrentTasks;
      if (max !== null && (!Number.isInteger(max) || max < 1)) {
        throw new BadRequestException({
          code: TEAM_ERRORS.TEAM_PARALLEL_LIMIT_INVALID,
          message: 'maxConcurrentTasks 必须为正整数或 null（null = 不限并发）',
        });
      }
      data.maxConcurrentTasks = max;
    }
    if ((dto as any).mainAgentMemberId !== undefined) {
      const raw = (dto as any).mainAgentMemberId;
      if (raw === null || String(raw).trim() === '') {
        data.mainAgentMemberId = null;
      } else {
        const memberId = String(raw).trim();
        const member = await this.prisma.teamMember.findUnique({
          where: { id: memberId },
        });
        if (!member || member.teamId !== id) {
          throw new BadRequestException({
            code: TEAM_ERRORS.MAIN_AGENT_NOT_MEMBER,
            message: '主 Agent 必须是团队成员',
          });
        }
        data.mainAgentMemberId = member.id;
      }
    }
    if (dto.mcpIdentityUserId !== undefined) {
      const uid = dto.mcpIdentityUserId?.trim() || null;
      if (uid) {
        const user = await this.prisma.user.findUnique({
          where: { id: uid },
          select: { id: true, enabled: true },
        });
        if (!user || !user.enabled) {
          throw new BadRequestException({
            code: TEAM_ERRORS.USER_NOT_FOUND,
            message: `MCP 固定身份用户 ${uid} 不存在或已禁用`,
          });
        }
        const membership = await this.prisma.teamUserMember.findUnique({
          where: { teamId_userId: { teamId: id, userId: uid } },
          select: { id: true },
        });
        if (!membership) {
          throw new BadRequestException({
            code: TEAM_ERRORS.MEMBER_NOT_FOUND,
            message: 'MCP 固定身份必须是该团队的用户成员',
          });
        }
      }
      data.mcpIdentityUserId = uid;
    }
    if (Object.keys(data).length === 0) {
      return this.findOne(id);
    }

    // version optimistic lock
    if (dto.version !== undefined) {
      const result = await this.prisma.team.updateMany({
        where: { id, version: dto.version },
        data: { ...data, version: { increment: 1 } },
      });
      if (result.count === 0) {
        throw new ConflictException({
          code: TEAM_ERRORS.VERSION_CONFLICT,
          message: '团队已被其他请求修改，请刷新后重试',
          details: { currentVersion: team.version },
        });
      }
    } else {
      await this.prisma.team.update({
        where: { id },
        data: { ...data, version: { increment: 1 } },
      });
    }

    const full = await this.findOne(id);
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId: id, action: 'update' },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId: id },
      { type: 'team', id },
    );
    return full;
  }

  /**
   * 删除团队（级联删除归属该团队的全部任务）。
   *
   * `force` 语义（产品确认 2026-11-10）：默认拦截**真正占用执行资源**的任务
   * （`in_progress` / `blocked`）；前端在用户二次确认「连同执行中任务一起删除」后带
   * `force=true` 重放，此时不再拦截，任务随团队一起级联删除。
   *
   * 注：`pending_review`（待验收）意味着 agent 已执行完毕、只是等人点验收，不占用
   * worker 执行资源，因此**默认可删**，无需 force。
   */
  /**
   * 设置团队 MCP 固定身份（自我服务端点）。
   *
   * - 普通团队成员：只能设成自己，或清除自己的；
   * - team owner/admin、平台管理员：可设成任意团队成员（或清空）。
   * 目标必须是该团队的用户成员。
   */
  async updateMcpIdentity(
    id: string,
    userId: string | null,
    actorUserId: string,
  ) {
    const team = await this.prisma.team.findUnique({
      where: { id },
      select: { id: true, mcpIdentityUserId: true },
    });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const actorSeat = await (this.prisma as any).teamUserMember.findUnique({
      where: { teamId_userId: { teamId: id, userId: actorUserId } },
      select: { role: true },
    });
    const isManager =
      (await isPlatformAdminByUserId(this.prisma, actorUserId)) ||
      (!!actorSeat && ['owner', 'admin'].includes(actorSeat.role));

    const target = userId?.trim() || null;
    if (target) {
      if (target !== actorUserId && !isManager) {
        throw new ForbiddenException({
          code: TEAM_ERRORS.ROLE_INSUFFICIENT,
          message: '普通成员只能把 MCP 固定身份设成自己',
        });
      }
      const targetSeat = await (this.prisma as any).teamUserMember.findUnique({
        where: { teamId_userId: { teamId: id, userId: target } },
        select: { id: true },
      });
      if (!targetSeat) {
        throw new BadRequestException({
          code: TEAM_ERRORS.MEMBER_NOT_FOUND,
          message: '目标用户不是该团队成员',
        });
      }
    } else if (
      team.mcpIdentityUserId &&
      team.mcpIdentityUserId !== actorUserId &&
      !isManager
    ) {
      throw new ForbiddenException({
        code: TEAM_ERRORS.ROLE_INSUFFICIENT,
        message: '普通成员只能清除自己的 MCP 固定身份',
      });
    }

    await this.prisma.team.update({
      where: { id },
      data: { mcpIdentityUserId: target, version: { increment: 1 } },
    });
    const full = await this.findOne(id);
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId: id, action: 'update' },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId: id },
      { type: 'team', id },
    );
    return full;
  }

  async remove(id: string, options: { force?: boolean } = {}) {
    const force = options.force === true;
    const team = await this.prisma.team.findUnique({
      where: { id },
      include: {
        currentTask: { select: { id: true, status: true } },
      },
    });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    // 真正占用执行资源的任务（pending_review 已执行完，不拦）：仅这些需要 force 才可删。
    const runningStatuses = ['in_progress', 'blocked'];
    const runningTask = await this.prisma.task.findFirst({
      where: {
        teamId: id,
        status: { in: runningStatuses },
      },
      select: { id: true, status: true },
    });
    if (runningTask && !force) {
      throw new ConflictException({
        code: TEAM_ERRORS.TEAM_TASK_RUNNING,
        message: '团队有执行中的任务，请等待完成或二次确认后强制删除',
        details: {
          taskId: runningTask.id,
          status: runningTask.status,
          // 前端据此决定是否弹出「强制删除」二次确认
          requiresForce: true,
        },
      });
    }
    // 待删任务：当前任务 + 归属该团队的其余任务（force 时含执行中任务）。
    const ownedTasks = await this.prisma.task.findMany({
      where: { teamId: id },
      select: { id: true },
    });
    const taskIds = [
      ...new Set(
        [
          team.currentTaskId,
          ...ownedTasks.map((t: { id: string }) => t.id),
        ].filter(Boolean) as string[],
      ),
    ];
    await this.prisma.$transaction(async (tx) => {
      try {
        if (tx.team?.update)
          await tx.team.update({
            where: { id },
            data: { mainAgentMemberId: null, currentTaskId: null },
          });
      } catch {}
      // 任务级联（依赖 → 被依赖：先清任务子表再删任务行）：
      // 链接表(Cascade 兜底仍显式清) → 事件/问题动态 → 问题/产出物版本 →
      // 产出物/记忆 → 任务消息 → 会话/实例解绑任务 → 队列 → 任务行。
      if (taskIds.length > 0) {
        await tx.taskMessageChannel.deleteMany({
          where: { taskId: { in: taskIds } },
        });
        await tx.taskNotificationChannel.deleteMany({
          where: { taskId: { in: taskIds } },
        });
        await tx.taskEvent.deleteMany({
          where: { taskId: { in: taskIds } },
        });
        const issues = await tx.issue.findMany({
          where: { taskId: { in: taskIds } },
          select: { id: true },
        });
        const issueIds = issues.map((i: { id: string }) => i.id);
        if (issueIds.length > 0) {
          await tx.issueActivity.deleteMany({
            where: { issueId: { in: issueIds } },
          });
        }
        await tx.issue.deleteMany({ where: { taskId: { in: taskIds } } });
        const artifacts = await tx.artifact.findMany({
          where: { taskId: { in: taskIds } },
          select: { id: true },
        });
        const artifactIds = artifacts.map((a: { id: string }) => a.id);
        if (artifactIds.length > 0) {
          await tx.artifactVersion.deleteMany({
            where: { artifactId: { in: artifactIds } },
          });
        }
        await tx.artifact.deleteMany({ where: { taskId: { in: taskIds } } });
        await tx.memory.deleteMany({ where: { taskId: { in: taskIds } } });
        await tx.agentQuestion.deleteMany({
          where: { taskId: { in: taskIds } },
        });
        await tx.message.deleteMany({ where: { taskId: { in: taskIds } } });
        // sessions.team_member_key 为 task_id NULL 时物化的生成列（uk 唯一）：
        // 先删本团队任务会话（否则 taskId 置空后与已存在的团队级会话键冲突 P2002），
        // 再对他团队残留行保持原解绑语义（键内嵌各自 team_id，不冲突）。
        await tx.session.deleteMany({
          where: { taskId: { in: taskIds }, teamId: id },
        });
        await tx.session.updateMany({
          where: { taskId: { in: taskIds } },
          data: { taskId: null },
        });
        await tx.taskGroupInstance.updateMany({
          where: { taskId: { in: taskIds } },
          data: { taskId: null },
        });
        await tx.task.deleteMany({ where: { id: { in: taskIds } } });
      }
      // 级联清理（子表对 team/teamMember 全为 Restrict，必须先清否则 500）：
      // 消息 → 频道 → 会话/实例（解绑成员+团队）→ 用户成员 → 成员 → 团队。
      const memberIds = (
        await tx.teamMember.findMany({
          where: { teamId: id },
          select: { id: true },
        })
      ).map((m: { id: string }) => m.id);
      const channelIds = (
        await tx.chatChannel.findMany({
          where: { teamId: id },
          select: { id: true },
        })
      ).map((c: { id: string }) => c.id);
      if (channelIds.length > 0) {
        await tx.message.deleteMany({
          where: { channelId: { in: channelIds } },
        });
      }
      await tx.chatChannel.deleteMany({ where: { teamId: id } });
      if (memberIds.length > 0) {
        await tx.session.updateMany({
          where: { teamMemberId: { in: memberIds } },
          data: { teamMemberId: null, teamId: null },
        });
        await tx.taskGroupInstance.updateMany({
          where: { teamMemberId: { in: memberIds } },
          data: { teamMemberId: null, teamId: null },
        });
      } else {
        await tx.session.updateMany({
          where: { teamId: id },
          data: { teamId: null },
        });
        await tx.taskGroupInstance.updateMany({
          where: { teamId: id },
          data: { teamId: null },
        });
      }
      await tx.teamUserMember.deleteMany({ where: { teamId: id } });
      await tx.teamMember.deleteMany({ where: { teamId: id } });
      await tx.team.delete({ where: { id } });
    });
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId: id, action: 'delete' },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_DELETED,
      { teamId: id },
      { type: 'team', id },
    );
    return { deleted: true, id };
  }

  async addMember(teamId: string, dto: AddMemberDto, userId?: string) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    // 成员选择解析（D17）：既有成员 / 内联新建 / 旧 roleId|agentId 形状。
    const plan = await this.resolveMemberSelection(dto);
    const agent = await this.prisma.agent.findUnique({
      where: { id: plan.agentId },
      select: { id: true, name: true },
    });
    if (!agent) {
      throw new NotFoundException({
        code: TEAM_ERRORS.AGENT_NOT_FOUND,
        message: `Agent ${plan.agentId} 不存在`,
      });
    }

    // 查找团队群聊频道（若不存在则仍建成员但不写系统消息），口径同 resetSessions。
    const teamChannel = await (this.prisma as any).chatChannel
      .findFirst({
        where: { teamId, type: CHANNEL_TYPE.team_group },
        select: { id: true },
      })
      .catch(() => null);
    const channelId: string | null = teamChannel?.id ?? null;

    let sysMsg: any = null;
    const member = await this.prisma.$transaction(async (tx) => {
      // 内联新建成员（D17）：与席位同事务；重复入群 / 重名均显式 409。
      let platformMemberId = plan.memberId;
      if (plan.createMember && plan.newMember) {
        if (!userId) {
          throw new BadRequestException({
            code: TEAM_ERRORS.MEMBER_SELECTION_CONFLICT,
            message: '内联新建成员缺少操作者上下文',
          });
        }
        const name = plan.newMember.name?.trim();
        if (!name) {
          throw new BadRequestException({
            code: TEAM_ERRORS.MEMBER_NAME_CONFLICT,
            message: '内联新建成员必须提供名称',
          });
        }
        platformMemberId = await this.idGen.nextId(ID_PREFIX.member);
        try {
          await tx.member.create({
            data: {
              id: platformMemberId,
              name,
              defaultRoleId: plan.roleId as string,
              agentId: plan.agentId,
              defaultModelId: plan.newMember.defaultModelId ?? null,
              preferredWorkerId: plan.newMember.preferredWorkerId ?? null,
              privateWorkDir: plan.newMember.privateWorkDir?.trim() || null,
              status: 'active',
              description: plan.newMember.description?.trim() || null,
              createdBy: userId,
            },
          });
        } catch (err) {
          this.rethrowMemberNameConflict(err, name);
        }
      }
      if (platformMemberId) {
        const dup = await tx.teamMember.findFirst({
          where: { teamId, memberId: platformMemberId },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            code: TEAM_ERRORS.MEMBER_ALREADY_IN_TEAM,
            message: '该成员已在团队中',
          });
        }
      }
      const seq = await this.nextSeqForUpdate(tx, teamId, plan.agentId);
      const alias =
        dto.alias?.trim() ||
        plan.memberName?.trim() ||
        this.defaultAlias(agent, seq, plan.role);
      const workDir = dto.workDir?.trim() || this.defaultWorkDir(agent, seq);
      if (!platformMemberId) {
        platformMemberId = await this.autoCreateMemberForSeat(tx, {
          baseName: `${alias}（${team.name}）`,
          roleId: plan.roleId ?? null,
          agentId: plan.agentId,
          createdBy: team.createdBy,
        });
      }
      const created = await tx.teamMember.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.teamMember),
          teamId,
          memberId: platformMemberId ?? null,
          agentId: plan.agentId,
          roleId: plan.roleId,
          alias,
          seq,
          workDir,
        },
      });
      await tx.team.update({
        where: { id: teamId },
        data: { version: { increment: 1 } },
      });
      // 群聊系统消息：团队级「已加入团队」，对齐任务级（tasksService.updateTeam）文案与落库口径。
      // 写在同一事务内，add 失败时不留下孤儿消息。
      if (channelId) {
        sysMsg = await tx.message.create({
          data: {
            id: await this.idGen.nextId(ID_PREFIX.message),
            channelId,
            senderType: SENDER_TYPE.system,
            senderId: null,
            content: { text: `${created.alias} 已加入团队`, parts: [] },
            mentions: null,
            status: MESSAGE_STATUS.sent,
          },
        });
      }
      return created;
    });

    if (sysMsg) {
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        {
          message: {
            id: sysMsg.id,
            channelId: sysMsg.channelId,
            senderType: sysMsg.senderType,
            senderId: sysMsg.senderId,
            content: sysMsg.content,
            mentions: sysMsg.mentions ?? [],
            status: sysMsg.status,
            createdAt:
              sysMsg.createdAt?.toISOString?.() ?? new Date().toISOString(),
          },
        },
        { type: 'channel', id: sysMsg.channelId },
      );
    }
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      {
        teamId,
        action: 'member_add',
        memberId: member.id,
        agentId: member.agentId,
        alias: member.alias,
        seq: member.seq,
      },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId, action: 'member_add', memberId: member.id },
      { type: 'team', id: teamId },
    );
    return this.findOne(teamId);
  }

  /**
   * DELETE /teams/:id/members/:memberId：移除成员 = 解除归属 + 删成员行，历史一条不删。
   *
   * 四张表对 `team_members.id` 全是 `ON DELETE RESTRICT` 且列可空
   * （`sessions.team_member_id`、`chat_channels.team_member_id`、
   * `task_group_instances.team_member_id`、`teams.main_agent_member_id`）
   * ⇒ 直接硬删成员行必被 FK 拦下（P2003 `Foreign key constraint violated on the fields:
   * (team_member_id)`，线上表现为 500）。
   * ⇒ 事务内固定顺序：清主 Agent 指针 → 解绑会话 → 解绑私聊频道 → 解绑任务组实例 → 删成员行。
   *
   * ⚠️ `chat_channels` 只能解绑不能删：`messages.channel_id` 同为 RESTRICT，
   * 有消息的频道删不掉；且 `@@unique([teamId, teamMemberId])` 在成员键置 NULL 时互不冲突。
   */
  async removeMember(teamId: string, memberId: string) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
    });
    if (!member || member.teamId !== teamId) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        const mainCleared = team.mainAgentMemberId === memberId;
        await tx.team.update({
          where: { id: teamId },
          data: mainCleared
            ? { mainAgentMemberId: null, version: { increment: 1 } }
            : { version: { increment: 1 } },
        });
        await tx.session.updateMany({
          where: { teamMemberId: memberId },
          data: { teamMemberId: null },
        });
        await tx.chatChannel.updateMany({
          where: { teamMemberId: memberId },
          data: { teamMemberId: null },
        });
        await tx.taskGroupInstance.updateMany({
          where: { teamMemberId: memberId },
          data: { teamMemberId: null },
        });
        await tx.teamMember.delete({ where: { id: memberId } });
      });
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        this.logger.warn(
          `removeMember 仍有 RESTRICT 关联，拒绝硬删 team=${teamId} member=${memberId}`,
        );
        throw new ConflictException({
          code: TEAM_ERRORS.MEMBER_HAS_HISTORY,
          message: '该成员仍有关联数据，无法移除',
        });
      }
      throw err;
    }
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'member_remove', memberId },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId, action: 'member_remove', memberId },
      { type: 'team', id: teamId },
    );
    return this.findOne(teamId);
  }

  /* ------------------------------ 团队邀请链接（无表迁移：HMAC 签名 token） ------------------------------ */

  /** 邀请 token 签名密钥：优先 TEAM_INVITE_SECRET，缺省回落到 JWT_SECRET（本地 dev 兜底）。 */
  private inviteSecret(): string {
    return (
      process.env.TEAM_INVITE_SECRET || process.env.JWT_SECRET || 'dev-secret'
    );
  }

  private signInvitePayload(payload: string): string {
    return createHmac('sha256', this.inviteSecret())
      .update(payload)
      .digest('base64url');
  }

  /**
   * 生成团队邀请链接（默认 7 天有效）。
   * token = base64url(payload).base64url(hmacSHA256(payload))，
   * payload = { t: 'team_invite', teamId, exp }（毫秒时间戳）。
   */
  async createInviteLink(teamId: string, ttlDays = 7) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const exp = Date.now() + ttlDays * 24 * 60 * 60 * 1000;
    const payload = Buffer.from(
      JSON.stringify({ t: 'team_invite', teamId, exp }),
    ).toString('base64url');
    const token = `${payload}.${this.signInvitePayload(payload)}`;
    return {
      teamId: team.id,
      teamName: team.name,
      token,
      url: `/teams/join?token=${encodeURIComponent(token)}`,
      expiresAt: new Date(exp).toISOString(),
    };
  }

  /** 校验并解析邀请 token；无效/过期统一 400 TEAM_INVITE_INVALID。 */
  private verifyInviteToken(tokenRaw: string): {
    teamId: string;
    exp: number;
  } {
    const invalid = () =>
      new BadRequestException({
        code: 'TEAM_INVITE_INVALID',
        message: '邀请链接无效或已过期，请向团队管理员重新获取',
      });
    const raw = (tokenRaw ?? '').trim();
    const parts = raw.split('.');
    if (parts.length !== 2) throw invalid();
    const [payload, sig] = parts;
    const expected = this.signInvitePayload(payload);
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw invalid();
    }
    let data: { t?: string; teamId?: string; exp?: number };
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch (err) {
      void err;
      throw invalid();
    }
    if (
      data?.t !== 'team_invite' ||
      typeof data.teamId !== 'string' ||
      !data.teamId ||
      typeof data.exp !== 'number' ||
      data.exp <= Date.now()
    ) {
      throw invalid();
    }
    return { teamId: data.teamId, exp: data.exp };
  }

  /** 通过邀请 token 加入团队（幂等：已是成员返回 alreadyMember=true）。 */
  async joinByInvite(tokenRaw: string, userId: string) {
    const { teamId } = this.verifyInviteToken(tokenRaw);
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new BadRequestException({
        code: 'TEAM_INVITE_TEAM_NOT_FOUND',
        message: '团队不存在或已解散',
      });
    }
    const ctx = getTenantContext();
    if (
      ctx?.workspaceId &&
      team.workspaceId &&
      ctx.workspaceId !== team.workspaceId
    ) {
      throw new BadRequestException({
        code: 'TEAM_INVITE_WORKSPACE_MISMATCH',
        message: '该团队不属于当前工作空间，请切换到对应空间后再打开邀请链接',
      });
    }
    const existing = await (this.prisma as any).teamUserMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (existing) {
      return { teamId, teamName: team.name, alreadyMember: true };
    }
    try {
      await (this.prisma as any).teamUserMember.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.teamUserMember),
          teamId,
          userId,
          role: 'member',
          joinedAt: new Date(),
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2002') throw err;
    }
    return { teamId, teamName: team.name, alreadyMember: false };
  }

  async addUserMember(teamId: string, dto: { userId: string; role?: string }) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const userId = dto?.userId?.trim();
    if (!userId) {
      throw new BadRequestException('用户 ID 不能为空');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException({
        code: TEAM_ERRORS.USER_NOT_FOUND,
        message: `用户 ${userId} 不存在`,
      });
    }
    const existing = await (this.prisma as any).teamUserMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (existing) {
      throw new ConflictException({
        code: TEAM_ERRORS.USER_ALREADY_MEMBER,
        message: '用户已是团队成员',
      });
    }
    let created: any;
    try {
      created = await (this.prisma as any).teamUserMember.create({
        data: {
          id: await this.idGen.nextId(ID_PREFIX.teamUserMember),
          teamId,
          userId,
          role: dto.role?.trim() || 'member',
          joinedAt: new Date(),
        },
      });
    } catch (err) {
      // 并发竞态：两请求同时 findUnique 未命中后同键 create → P2002，重读确认后报干净 409
      if ((err as { code?: string })?.code === 'P2002') {
        this.logger.warn(
          `addUserMember 并发竞态 team=${teamId} user=${userId}，重读确认`,
        );
        const raced = await (this.prisma as any).teamUserMember.findUnique({
          where: { teamId_userId: { teamId, userId } },
        });
        if (raced) {
          throw new ConflictException({
            code: TEAM_ERRORS.USER_ALREADY_MEMBER,
            message: '用户已是团队成员',
          });
        }
      }
      throw err;
    }
    await this.prisma.team.update({
      where: { id: teamId },
      data: { version: { increment: 1 } },
    });
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'user_member_add', userMemberId: created.id, userId },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId, action: 'user_member_add', userMemberId: created.id },
      { type: 'team', id: teamId },
    );
    return this.findOne(teamId);
  }

  async removeUserMember(teamId: string, userId: string) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const member = await (this.prisma as any).teamUserMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!member) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    // 孤儿团队守卫：至少保留一个用户成员；owner 至少保留一个。
    const remaining = await (this.prisma as any).teamUserMember.count({
      where: { teamId },
    });
    if (remaining <= 1) {
      throw new BadRequestException({
        code: TEAM_ERRORS.LAST_USER_MEMBER,
        message: '团队至少保留一个用户成员，不能删除最后一人',
      });
    }
    if (member.role === 'owner') {
      const owners = await (this.prisma as any).teamUserMember.count({
        where: { teamId, role: 'owner' },
      });
      if (owners <= 1) {
        throw new BadRequestException({
          code: TEAM_ERRORS.LAST_OWNER,
          message: '团队至少保留一个 owner，请先转移所有权',
        });
      }
    }
    await (this.prisma as any).teamUserMember.delete({
      where: { id: member.id },
    });
    await this.prisma.team.update({
      where: { id: teamId },
      data: { version: { increment: 1 } },
    });
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'user_member_remove', userMemberId: member.id, userId },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId, action: 'user_member_remove', userMemberId: member.id },
      { type: 'team', id: teamId },
    );
    return this.findOne(teamId);
  }

  async updateMember(teamId: string, memberId: string, dto: UpdateMemberDto) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
    });
    if (!member || member.teamId !== teamId) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    const data: any = {};
    if (dto.alias !== undefined) data.alias = dto.alias?.trim() || null;
    if (dto.workDir !== undefined) data.workDir = dto.workDir?.trim() || null;
    if (dto.overrideModelId !== undefined)
      data.overrideModelId = dto.overrideModelId?.trim() || null;
    // 弱校验（同团队级 preferredWorkerId，见 update()）：worker 是软引用，可达性属运行期事实，纯配置操作不应被节点状态阻断。
    if (dto.preferredWorkerId !== undefined)
      data.preferredWorkerId = dto.preferredWorkerId?.trim() || null;
    /** 角色重绑解析出的外部槽位默认值（规则 5）；仅在成员当前值为空时才应用（prefill ≠ override）。 */
    if (dto.agentId !== undefined || dto.roleId !== undefined) {
      // 同一优先级判定点（resolveMemberBinding）：显式 agentId 优先；只改 roleId 时用其默认
      // Agent 预填。roleId 显式清空（null/空串）不再允许——Q5：平台不支持无岗位成员。
      const roleCleared =
        dto.roleId === null || String(dto.roleId ?? '').trim() === '';
      if (dto.roleId !== undefined && roleCleared) {
        throw new BadRequestException({
          code: TEAM_ERRORS.MEMBER_ROLE_REQUIRED,
          message: '成员必须绑定岗位（AgentRole），不支持解绑为无岗位',
        });
      }
      if (dto.agentId?.trim()) {
        data.agentId = dto.agentId.trim();
        if (dto.roleId !== undefined) {
          data.roleId = dto.roleId.trim();
        }
      } else {
        const binding = await this.resolveMemberBinding({ roleId: dto.roleId });
        data.agentId = binding.agentId;
        data.roleId = binding.roleId;
      }
      if (data.agentId && data.agentId !== member.agentId) {
        const nextAgent = await this.prisma.agent.findUnique({
          where: { id: data.agentId },
          select: { id: true },
        });
        if (!nextAgent) {
          throw new NotFoundException({
            code: TEAM_ERRORS.AGENT_NOT_FOUND,
            message: `Agent ${data.agentId} 不存在`,
          });
        }
      }
    }
    if (Object.keys(data).length === 0) {
      return this.findOne(teamId);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.teamMember.update({ where: { id: memberId }, data });
      await tx.team.update({
        where: { id: teamId },
        data: { version: { increment: 1 } },
      });
    });
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'member_update', memberId },
      { type: 'global' },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_UPDATED,
      { teamId, action: 'member_update', memberId },
      { type: 'team', id: teamId },
    );
    return this.findOne(teamId);
  }

  /**
   * 手动重置团队会话（幂等，Todo7）：
   * 批量 soft-remove TaskGroupInstance 先于 delete，再 delete+create 新 s_ 行，Memory 不删，
   * 同事务写入系统消息“已为下一任务开新会话”并广播 chat.message.new + team.changed。
   */
  async resetSessions(teamId: string) {
    if (isMemberSessionScope()) {
      throw new BadRequestException({
        code: 'TEAM_RESET_DISABLED',
        message:
          '已启用成员全局会话（SESSION_SCOPE=member）：请到成员库重置该成员的全局会话，团队重置不再可用',
      });
    }
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const members = await this.prisma.teamMember.findMany({
      where: { teamId },
      select: { id: true },
    });
    if (members.length === 0) {
      return { reset: 0, teamId };
    }
    const memberIds = members.map((m) => m.id);
    // 幂等：无会话需重置时直接返回（已重置状态再次调用 selections 为空即 0）
    const existingCount = await this.prisma.session.count({
      where: { teamMemberId: { in: memberIds } },
    } as any);
    if (existingCount === 0) {
      return { reset: 0, teamId };
    }

    // 查找团队群聊频道（若不存在则仍重置会话但不写系统消息）
    const teamChannel = await (this.prisma as any).chatChannel
      .findFirst({
        where: { teamId, type: CHANNEL_TYPE.team_group },
        select: { id: true },
      })
      .catch(() => null);
    const channelId: string | null = teamChannel?.id ?? null;

    let resetCount = 0;
    let sysMsg: any = null;
    await this.prisma.$transaction(async (tx: any) => {
      const sessions = await tx.session.findMany({
        where: { teamMemberId: { in: memberIds } },
        select: {
          id: true,
          taskId: true,
          agentId: true,
          teamMemberId: true,
          workerId: true,
          instanceRef: true,
        },
      });
      if (!sessions || sessions.length === 0) {
        resetCount = 0;
        return;
      }
      for (const s of sessions as any[]) {
        if (s.workerId && s.instanceRef) {
          await tx.taskGroupInstance.updateMany({
            where: {
              taskId: s.taskId,
              workerId: s.workerId,
              instanceId: s.instanceRef,
              removedAt: null,
            },
            data: { removedAt: new Date() },
          });
        }
      }
      const ids = (sessions as any[]).map((s) => s.id);
      await tx.session.deleteMany({ where: { id: { in: ids } } });
      for (const s of sessions as any[]) {
        await tx.session.create({
          data: {
            id: await this.idGen.nextId('s'),
            taskId: null,
            teamId,
            agentId: s.agentId,
            teamMemberId: s.teamMemberId,
            status: 'created',
          },
        });
      }
      resetCount = sessions.length;
      if (channelId) {
        sysMsg = await tx.message.create({
          data: {
            id: await this.idGen.nextId('m'),
            channelId,
            senderType: SENDER_TYPE.system,
            senderId: null,
            content: { text: '已为下一任务开新会话', parts: [] },
            mentions: null,
            status: MESSAGE_STATUS.sent,
          },
        });
      }
    });

    if (sysMsg) {
      await this.realtime.broadcast(
        EVENT_TYPES.CHAT_MESSAGE_NEW,
        {
          message: {
            id: sysMsg.id,
            channelId: sysMsg.channelId,
            senderType: sysMsg.senderType,
            senderId: sysMsg.senderId,
            content: sysMsg.content,
            mentions: sysMsg.mentions ?? [],
            status: sysMsg.status,
            createdAt:
              sysMsg.createdAt?.toISOString?.() ?? new Date().toISOString(),
          },
        },
        { type: 'channel', id: sysMsg.channelId },
      );
    }
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'reset_sessions', count: resetCount },
      { type: 'team', id: teamId },
    );
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'reset_sessions', count: resetCount },
      { type: 'global' },
    );
    return { reset: resetCount, teamId };
  }

  async resetMemberSession(teamId: string, memberId: string) {
    const team = await this.prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new NotFoundException({
        code: TEAM_ERRORS.TEAM_NOT_FOUND,
        message: '团队不存在',
      });
    }
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
    });
    if (!member || member.teamId !== teamId) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    const newId = await this.idGen.nextId('s');
    const session = await this.prisma.$transaction(async (tx: any) => {
      const sessions = await tx.session.findMany({
        where: { teamMemberId: memberId },
        select: {
          id: true,
          taskId: true,
          agentId: true,
          teamMemberId: true,
          workerId: true,
          instanceRef: true,
        },
      });
      for (const s of sessions ?? []) {
        if (s.workerId && s.instanceRef) {
          await tx.taskGroupInstance.updateMany({
            where: {
              taskId: s.taskId,
              workerId: s.workerId,
              instanceId: s.instanceRef,
              removedAt: null,
            },
            data: { removedAt: new Date() },
          });
        }
      }
      await tx.session.deleteMany({ where: { teamMemberId: memberId } });
      return tx.session.create({
        data: {
          id: newId,
          taskId: null,
          teamId: teamId,
          agentId: member.agentId,
          teamMemberId: memberId,
          status: 'created',
        },
      });
    });
    await this.realtime.broadcast(
      EVENT_TYPES.TEAM_CHANGED,
      { teamId, action: 'reset_session', memberId },
      { type: 'team', id: teamId },
    );
    return { teamId, memberId, session };
  }

  /**
   * 成员当前模型会话统计（群聊成员详情右侧面板）：
   * 平台 Session（按 teamMemberId 取绑定 worker 的会话）→ worker `GET /sessions/:id/info`
   * → 关联本地 models 表取上下文窗口大小并计算上下文使用率。
   *
   * 失败/未绑定时返回 `{available:false, reason}`（HTTP 200），避免面板因节点离线整块报错。
   */
  async getMemberSessionInfo(teamId: string, memberId: string) {
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
      select: { id: true, teamId: true },
    });
    if (!member || member.teamId !== teamId) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    const sessions = await this.prisma.session.findMany({
      where: { teamMemberId: memberId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        teamId: true,
        taskId: true,
        instanceRef: true,
        workerId: true,
        createdAt: true,
        updatedAt: true,
        status: true,
      },
    });
    const session =
      sessions.find(
        (s: any) =>
          s.teamId === teamId &&
          s.taskId === null &&
          !!s.instanceRef &&
          !!s.workerId,
      ) ??
      sessions.find((s: any) => !!s.instanceRef && !!s.workerId) ??
      sessions[0] ??
      null;
    if (!session) {
      return {
        available: false as const,
        reason: 'NO_SESSION',
        sessionId: null,
      };
    }
    if (!session.instanceRef || !session.workerId) {
      return {
        available: false as const,
        reason: 'NO_SESSION_BOUND',
        sessionId: session.id,
      };
    }
    const workerRow = await this.prisma.worker.findUnique({
      where: { id: session.workerId },
      select: { id: true, capabilities: true },
    });
    if (!workerRow) {
      return {
        available: false as const,
        reason: 'WORKER_NOT_FOUND',
        sessionId: session.id,
      };
    }
    let info: Awaited<ReturnType<typeof this.workerClient.getSessionInfo>>;
    try {
      info = await this.workerClient.getSessionInfo(
        { id: workerRow.id, capabilities: workerRow.capabilities },
        session.instanceRef,
      );
    } catch (err) {
      this.logger.warn(
        `[teams] 取成员会话信息失败 team=${teamId} member=${memberId} session=${session.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {
        available: false as const,
        reason: 'WORKER_UNAVAILABLE',
        sessionId: session.id,
      };
    }
    let modelRow: { name?: string; capabilities?: unknown } | null = null;
    try {
      if (info.providerID && info.modelID) {
        const candidates = [info.modelID];
        if (info.modelID.startsWith(`${info.providerID}/`)) {
          candidates.push(info.modelID.slice(info.providerID.length + 1));
        }
        for (const candidate of candidates) {
          modelRow = await this.prisma.model.findFirst({
            where: { providerID: info.providerID, modelID: candidate },
            select: { name: true, capabilities: true },
          });
          if (modelRow) break;
        }
      }
    } catch (err) {
      this.logger.warn(
        `[teams] 会话模型能力查询失败 session=${session.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const tokens = info.tokens ?? {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    };
    const totalTokens =
      (tokens.input ?? 0) +
      (tokens.output ?? 0) +
      (tokens.reasoning ?? 0) +
      (tokens.cache?.read ?? 0) +
      (tokens.cache?.write ?? 0);
    const contextLimit = parseContextLimit(modelRow?.capabilities);
    const contextTokens =
      typeof info.contextTokens === 'number' &&
      Number.isFinite(info.contextTokens)
        ? info.contextTokens
        : null;
    const usagePercent =
      contextLimit !== null && contextTokens !== null
        ? Math.round((contextTokens / contextLimit) * 1000) / 10
        : null;
    return {
      available: true as const,
      sessionId: session.id,
      title: info.title ?? null,
      agent: info.agent ?? null,
      providerID: info.providerID ?? null,
      modelID: info.modelID ?? null,
      modelName: modelRow?.name ?? null,
      contextLimit,
      contextTokens,
      usagePercent,
      cost: typeof info.cost === 'number' ? info.cost : null,
      tokens,
      totalTokens,
      createdAt:
        typeof info.createdAt === 'number'
          ? info.createdAt
          : (session.createdAt?.getTime?.() ?? null),
      updatedAt:
        typeof info.updatedAt === 'number'
          ? info.updatedAt
          : (session.updatedAt?.getTime?.() ?? null),
      messageCount: info.messageCount ?? 0,
      userMessageCount: info.userMessageCount ?? 0,
      assistantMessageCount: info.assistantMessageCount ?? 0,
    };
  }

  /**
   * 手动压缩成员当前会话上下文（成员详情右栏「压缩会话」按钮）。
   *
   * 与 getMemberSessionInfo 同一会话定位口径；调用 worker `POST /sessions/:id/compact`。
   * 失败返回结构化 `{ok:false, code, message}`（HTTP 200），由面板直接展示原因。
   */
  async compactMemberSession(teamId: string, memberId: string) {
    const member = await this.prisma.teamMember.findUnique({
      where: { id: memberId },
      select: { id: true, teamId: true },
    });
    if (!member || member.teamId !== teamId) {
      throw new NotFoundException({
        code: TEAM_ERRORS.MEMBER_NOT_FOUND,
        message: '成员不存在',
      });
    }
    const sessions = await this.prisma.session.findMany({
      where: { teamMemberId: memberId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        teamId: true,
        taskId: true,
        instanceRef: true,
        workerId: true,
      },
    });
    const session =
      sessions.find(
        (s: any) =>
          s.teamId === teamId &&
          s.taskId === null &&
          !!s.instanceRef &&
          !!s.workerId,
      ) ??
      sessions.find((s: any) => !!s.instanceRef && !!s.workerId) ??
      sessions[0] ??
      null;
    if (!session) {
      return {
        ok: false as const,
        code: 'NO_SESSION',
        message: '该成员尚未建立可压缩的会话',
      };
    }
    if (!session.instanceRef || !session.workerId) {
      return {
        ok: false as const,
        code: 'NO_SESSION_BOUND',
        message: '该成员的会话尚未绑定执行节点，暂无可压缩内容',
      };
    }
    const workerRow = await this.prisma.worker.findUnique({
      where: { id: session.workerId },
      select: { id: true, capabilities: true },
    });
    if (!workerRow) {
      return {
        ok: false as const,
        code: 'WORKER_NOT_FOUND',
        message: '成员所在执行节点不存在',
      };
    }
    let result: Awaited<ReturnType<typeof this.workerClient.compactSession>>;
    try {
      result = await this.workerClient.compactSession(
        { id: workerRow.id, capabilities: workerRow.capabilities },
        session.instanceRef,
      );
    } catch (err) {
      this.logger.warn(
        `[teams] 压缩成员会话失败 team=${teamId} member=${memberId} session=${session.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      const status =
        typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : undefined;
      if (status === 404) {
        return {
          ok: false as const,
          code: 'WORKER_UNSUPPORTED',
          message: '该成员所在节点版本较旧，暂不支持压缩会话，请先更新 Worker',
        };
      }
      return {
        ok: false as const,
        code: 'WORKER_UNAVAILABLE',
        message: '成员所在节点不可用，暂时无法压缩会话',
      };
    }
    if (result.status === 'compacted') {
      try {
        await this.prisma.session.update({
          where: { id: session.id },
          data: {
            compactedAt: new Date(),
            compactTokenBefore:
              typeof result.tokensBefore === 'number'
                ? result.tokensBefore
                : null,
            compactTokenAfter:
              typeof result.tokensAfter === 'number'
                ? result.tokensAfter
                : null,
          },
        });
      } catch {
        // 观测字段落库失败不影响压缩结果展示
      }
      return {
        ok: true as const,
        status: 'compacted',
        tokensBefore: result.tokensBefore ?? null,
        tokensAfter: result.tokensAfter ?? null,
        message: '会话上下文已压缩',
      };
    }
    if (result.status === 'unsupported') {
      return {
        ok: false as const,
        status: 'unsupported',
        code: 'UNSUPPORTED',
        message: result.reason || '当前引擎不支持手动压缩会话',
      };
    }
    if (result.status === 'timeout') {
      return {
        ok: false as const,
        status: 'timeout',
        code: 'TIMEOUT',
        message: '压缩等待超时，可能仍在后台进行，请稍后查看会话信息',
      };
    }
    return {
      ok: false as const,
      status: 'failed',
      code: 'COMPACT_FAILED',
      message: `压缩失败：${result.reason || 'opencode 压缩失败'}`,
    };
  }

  /**
   * 成员 ⇄ 角色绑定解析（唯一优先级判定点，agent-role-entity todo 7 + opencode-native todo 7）。
   *
   * **优先级规则（全流程唯一事实来源）**：
   *   1. 显式 `agentId` **恒胜出**——用户明确选了 agent，就绝不被角色的默认值覆盖。
   *   2. 只给 `roleId`（未显式给 `agentId`）→ 用 `AgentRole.defaultAgentId` 预填 `agentId`
   *      （「选岗位，Agent 随岗位来」）。
   *   3. `roleId` 指向的角色 `defaultAgentId` 为空 → 400 `ROLE_DEFAULT_AGENT_MISSING`
   *      （角色没有任何可预填绑定位，无法只凭岗位定位 Agent）。
   *   4. **`roleId` 必填**（Q5：平台不支持无岗位成员）→ 缺 `roleId`（或显式解绑）→ 400
   *      `MEMBER_ROLE_REQUIRED`。这是服务端唯一权威判定点；`AddMemberDto`/`UpdateMemberDto`
   *      仅注释说明，不在此加 `IsNotEmpty`（内部调用方也走本方法）。
   */
  private async resolveMemberBinding<
    T extends {
      agentId?: string;
      roleId?: string;
    },
  >(
    input: T,
  ): Promise<
    T & {
      agentId: string;
      roleId: string | null;
      role: { key: string; name: string } | null;
    }
  > {
    const explicitAgentId = input.agentId?.trim() || null;
    const roleId = input.roleId?.trim() || null;

    // 规则 4（Q5）：成员必须绑定岗位——缺 roleId 一律拒绝，不提供无岗位兼容路径。
    if (!roleId) {
      throw new BadRequestException({
        code: TEAM_ERRORS.MEMBER_ROLE_REQUIRED,
        message: '成员必须绑定岗位（AgentRole）：请提供 roleId',
      });
    }

    // 角色行一次查询，供标签、defaultAgentId（规则 2）与外部槽位预填（规则 5）共用。
    const role = await this.prisma.agentRole.findUnique({
      where: { id: roleId },
      select: {
        id: true,
        key: true,
        name: true,
        defaultAgentId: true,
      },
    });
    if (!role) {
      throw new NotFoundException({
        code: TEAM_ERRORS.ROLE_NOT_FOUND,
        message: `AgentRole ${roleId} 不存在`,
      });
    }
    const roleBinding = { key: role.key, name: role.name };

    if (explicitAgentId) {
      // 规则 1：显式 agentId 优先；roleId 必填并随行持久化（不覆盖 agent 选择）。
      return {
        ...input,
        agentId: explicitAgentId,
        roleId,
        role: roleBinding,
      };
    }

    if (!role.defaultAgentId) {
      // 规则 3：角色没有任何可预填绑定位 → 要求显式 agentId。
      throw new BadRequestException({
        code: TEAM_ERRORS.ROLE_DEFAULT_AGENT_MISSING,
        message: `角色 ${roleId} 未设置默认 Agent，请显式指定 agentId`,
      });
    }
    // 规则 2：只给 roleId → 用角色默认 Agent 预填。
    return {
      ...input,
      agentId: role.defaultAgentId,
      roleId,
      role: roleBinding,
    };
  }

  /**
   * 成员选择解析（D17）：
   * - `memberId`：引用成员库成员（校验存在且 active，取成员的 Agent/默认岗位）
   * - `newMember`：内联新建（只做 Agent/岗位解析与校验，Member 行在事务内创建）
   * - 两者都无：旧 `roleId`/`agentId` 形状（保持既有行为，member_id 为 NULL）
   * 只读校验；真正的 Member 写入在事务内，保证「建人 + 入群」原子。
   */
  private async resolveMemberSelection(input: any): Promise<TeamMemberPlan> {
    const memberId = input.memberId?.trim() || null;
    const newMember = input.newMember;
    if (memberId && newMember) {
      throw new BadRequestException({
        code: TEAM_ERRORS.MEMBER_SELECTION_CONFLICT,
        message: 'memberId 与 newMember 只能二选一',
      });
    }

    if (memberId) {
      const member = await this.prisma.member.findUnique({
        where: { id: memberId },
        select: {
          id: true,
          name: true,
          status: true,
          agentId: true,
          defaultRoleId: true,
        },
      });
      if (!member) {
        throw new NotFoundException({
          code: TEAM_ERRORS.MEMBER_NOT_FOUND,
          message: `成员 ${memberId} 不存在`,
        });
      }
      if (member.status !== 'active') {
        throw new BadRequestException({
          code: TEAM_ERRORS.MEMBER_DISABLED,
          message: `成员 ${member.name} 已停用，不能加入群聊`,
        });
      }
      const role = await this.prisma.agentRole.findUnique({
        where: { id: member.defaultRoleId },
        select: { key: true, name: true },
      });
      return {
        memberId: member.id,
        createMember: false,
        agentId: member.agentId,
        roleId: member.defaultRoleId,
        role: role ? { key: role.key, name: role.name } : null,
        alias: input.alias,
        workDir: input.workDir,
        memberName: member.name,
      };
    }

    if (newMember) {
      const binding = await this.resolveMemberBinding({
        agentId: newMember.agentId,
        roleId: newMember.roleId,
      } as any);
      return {
        memberId: null,
        createMember: true,
        newMember,
        agentId: binding.agentId,
        roleId: binding.roleId,
        role: binding.role,
        alias: input.alias,
        workDir: input.workDir,
        memberName: newMember.name,
      };
    }

    const binding = await this.resolveMemberBinding(input);
    return {
      memberId: null,
      createMember: false,
      agentId: binding.agentId,
      roleId: binding.roleId,
      role: binding.role,
      alias: input.alias,
      workDir: input.workDir,
    };
  }

  private rethrowMemberNameConflict(err: unknown, name: string): never {
    if ((err as { code?: string })?.code === 'P2002') {
      throw new ConflictException({
        code: TEAM_ERRORS.MEMBER_NAME_CONFLICT,
        message: `成员名「${name}」已存在`,
      });
    }
    throw err;
  }

  private async nextSeqForUpdate(
    tx: any,
    teamId: string,
    agentId: string,
  ): Promise<number> {
    // row-level lock: SELECT MAX(seq) FOR UPDATE inside transaction
    const rows: Array<{ maxSeq: number | null }> = await tx.$queryRawUnsafe(
      'SELECT MAX(seq) as maxSeq FROM team_members WHERE team_id = ? AND agent_id = ? FOR UPDATE',
      teamId,
      agentId,
    );
    const max = rows[0]?.maxSeq ?? null;
    // fallback for prisma aggregate style (test mocks use aggregate), but raw is primary
    if (max === null || max === undefined) {
      // try aggregate as fallback if raw returns empty (e.g., sqlite test)
      try {
        const agg = await tx.teamMember.aggregate({
          _max: { seq: true },
          where: { teamId, agentId },
        });
        return (agg._max.seq ?? 0) + 1;
      } catch {
        return 1;
      }
    }
    return (max ?? 0) + 1;
  }

  /**
   * 实例默认别名：`<角色中文名>-<seq>`（FR-08 别名默认规则）。
   *
   * 标签来源（agent-role-decommission todo 5）：`TeamMember.roleId → AgentRole.name`；
   * 未绑角色/关联缺失 → 回退 `agent.name`（**绝不产出空标签**）。与迁移前
   * `ROLE_LABELS[agent.role] ?? agent.name` 对 seed 数据逐字节一致（内置行
   * `AgentRole.key === 旧 agents.role`，`name` 即原映射值）。
   */
  private defaultAlias(
    agent: { name: string },
    seq: number,
    role?: { key: string; name: string } | null,
  ): string {
    return `${roleLabelOf({ role }, agent.name)}-${seq}`;
  }

  /**
   * 实例默认工作目录 `/data/vteam-worker/<sanitize(base)>`（同实例多成员追加 `-<seq>`）。
   *
   * `base` 取 `agent.name`（存量行为逐字节不变）。
   */
  private defaultWorkDir(
    agent: { name: string; id?: string },
    seq: number,
  ): string {
    const base = sanitizeWorkDirName(agent.name ?? agent.id ?? 'agent');
    return seq > 1
      ? `/data/vteam-worker/${base}-${seq}`
      : `/data/vteam-worker/${base}`;
  }

  /**
   * 成员「当前运行节点」（currentWorkerId）查询：teamMemberId → workerId 映射。
   *
   * 取的是**团队会话行**：`Session.taskId` 为空的行（uk_sessions_team_member 唯一键只约束
   * task-less 行 ⇒ 每个 (teamId, teamMemberId) 至多一行团队会话，映射天然无歧义）。
   * workerId = 会话当前绑定的 worker（null = 会话存在但未绑定节点 / 成员尚无会话）。
   *
   * ⚠️ 查询次数约束：必须「一次查整批」——findAll 传整页 teamIds，绝不在成员循环里查库（N+1）。
   * 这是纯只读投影（不改任何写路径 / 不改 preferredWorkerId 语义）。
   */
  private async currentWorkerByMember(
    teamIds: string[],
  ): Promise<Map<string, string | null>> {
    const map = new Map<string, string | null>();
    const ids = (teamIds ?? []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    if (ids.length === 0) return map;
    const rows = (await this.prisma.session.findMany({
      where: { teamId: { in: ids }, taskId: null },
      select: { teamMemberId: true, workerId: true },
    })) as
      | {
          teamMemberId: string | null;
          workerId: string | null;
        }[]
      | null;
    for (const r of rows ?? []) {
      // 同一成员理论上只有一行团队会话；防御性取首条，避免重复行导致映射漂移。
      if (r?.teamMemberId && !map.has(r.teamMemberId)) {
        map.set(r.teamMemberId, r.workerId ?? null);
      }
    }
    return map;
  }

  /**
   * 席位 → 会话运行状态（成员头像黄点/绿点的数据源）。
   *
   * 为什么不能只看成员库 `member.session.busyState`：老席位（`team_members.member_id`
   * 为 null，成员库解耦前建的数据）根本没有 member 行，`memberId` 取不到就没状态，
   * 表现就是「成员明明在干活、头像却没有状态点」。
   * 这里按 `session.team_member_id`（席位 id）取，**不依赖 memberId**，新老席位都能覆盖；
   * 同一席位有多条会话时优先取 `busy_state='running'` 的那条。
   */
  private async sessionStatusBySeat(teamIds: string[]): Promise<
    Map<
      string,
      {
        busyState: string;
        status: string;
        busySince: Date | null;
        lastTurnOutcome: string | null;
        lastActivityAt: Date | null;
        updatedAt: Date;
        backgroundTasks: Array<{
          id: string;
          command: string;
          status: string;
          pid?: number;
          startedAt?: string;
        }>;
      }
    >
  > {
    const map = new Map<
      string,
      {
        busyState: string;
        status: string;
        busySince: Date | null;
        lastTurnOutcome: string | null;
        lastActivityAt: Date | null;
        updatedAt: Date;
        backgroundTasks: Array<{
          id: string;
          command: string;
          status: string;
          pid?: number;
          startedAt?: string;
        }>;
      }
    >();
    const ids = (teamIds ?? []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    if (ids.length === 0) return map;
    const rows = (await this.prisma.session.findMany({
      where: { teamId: { in: ids }, teamMemberId: { not: null } },
      select: {
        teamMemberId: true,
        busyState: true,
        // session.status：会话生命周期态（created/running/idle/frozen）。
        // ⚠️ 为什么必须一并读：busy_state 只在 **轮次台账路径**（session_turns.claimNext）
        // 被写成 running，而**团队直聊（team-mode，无 task）不写轮次台账** ⇒ busy_state
        // 恒为 idle，前端头像的状态点因此永远不亮（线上实测 tmm_0000000025 正在执行、
        // status=running，busy_state 却是 idle）。status 在两个路径都会被置 running，
        // 且僵尸态由 scanIdleSessions 兜底收敛，是更可靠的「正在执行」信号。
        status: true,
        busySince: true,
        lastTurnOutcome: true,
        lastActivityAt: true,
        updatedAt: true,
        backgroundTasks: true,
      },
      orderBy: { updatedAt: 'desc' },
    })) as
      | {
          teamMemberId: string | null;
          busyState: string;
          status?: string | null;
          busySince: Date | null;
          lastTurnOutcome: string | null;
          lastActivityAt: Date | null;
          updatedAt: Date;
          backgroundTasks?: unknown;
        }[]
      | null;
    for (const r of rows ?? []) {
      if (!r?.teamMemberId) continue;
      // 防御：只认带 busyState 的完整行（部分旧调用/测试 mock 可能只投影 workerId），
      // 否则会产出 { busyState: undefined } 的假状态，前端当成「有会话但状态未知」。
      if (typeof r.busyState !== 'string') continue;
      const prev = map.get(r.teamMemberId);
      const backgroundTasks = parseBackgroundTasks(r.backgroundTasks);
      const isRunning = r.busyState === 'running' || r.status === 'running';
      const rank = (running: boolean, bgCount: number): number =>
        running ? 2 : bgCount > 0 ? 1 : 0;
      const prevRank = prev
        ? rank(
            prev.busyState === 'running' || prev.status === 'running',
            prev.backgroundTasks.length,
          )
        : -1;
      // 优先级：running > 有后台任务 > 其他（一个席位可能既有团队级会话又有任务级会话）
      if (!prev || rank(isRunning, backgroundTasks.length) > prevRank) {
        map.set(r.teamMemberId, {
          busyState: r.busyState,
          status: typeof r.status === 'string' ? r.status : '',
          busySince: r.busySince ?? null,
          lastTurnOutcome: r.lastTurnOutcome ?? null,
          lastActivityAt: r.lastActivityAt ?? null,
          updatedAt: r.updatedAt,
          backgroundTasks,
        });
      }
    }
    return map;
  }

  private toTeamDto(
    team: any,
    activeTaskCount = 0,
    lastActivityAt: Date | null = null,
    currentWorkerMap?: Map<string, string | null>,
    sessionStatusMap?: Map<
      string,
      {
        busyState: string;
        status?: string;
        busySince: Date | null;
        lastTurnOutcome: string | null;
        lastActivityAt: Date | null;
        updatedAt: Date;
        backgroundTasks?: Array<{
          id: string;
          command: string;
          status: string;
          pid?: number;
          startedAt?: string;
        }>;
      }
    >,
  ) {
    const members = (team.members ?? []).map((m: any) => ({
      id: m.id,
      teamId: m.teamId,
      // 平台成员引用（旧数据/旧形状为 null；回填后非空）
      memberId: m.memberId ?? null,
      member: m.member
        ? {
            id: m.member.id,
            name: m.member.name,
            status: m.member.status,
            agentId: m.member.agentId,
            defaultRoleId: m.member.defaultRoleId,
          }
        : null,
      agentId: m.agentId,
      roleId: m.roleId ?? null,
      alias: m.alias,
      seq: m.seq,
      workDir: m.workDir,
      overrideModelId: m.overrideModelId,
      // 成员级首选 worker（null = 跟随团队设置；成员的显式选择优先于团队级）。
      // ⚠️ 必须与 tasks.service.ts 任务实例投影同步返回，缺一处会让正确值被 null 覆盖（既有踩坑）。
      preferredWorkerId: m.preferredWorkerId ?? null,
      // 成员会话**当前实际绑定**的 worker（运行节点）；null = 尚无会话 / 会话未绑定节点。
      // 与 preferredWorkerId（配置偏好）是两个维度：用户改偏好后，实际绑定可能尚未迁移，
      // 缺此字段前端只能看到偏好值，无法区分「已生效」与「未生效」。
      // ⚠️ 必须与 tasks.service.ts 任务实例投影同步返回，缺一处会让正确值被 null 覆盖（既有踩坑）。
      // ⚠️ 恒返回（拿不到就 null），不得条件省略——否则另一侧投影的 null 会把它覆盖掉。
      currentWorkerId: currentWorkerMap?.get(m.id) ?? null,
      /**
       * 席级会话运行状态（成员头像状态点数据源）。
       * running → 前端黄点「执行中」；idle 且 lastTurnOutcome 存在 → 绿点「有新输出」；
       * null → 无会话（不显示状态点）。恒返回（拿不到就 null），避免另一侧投影覆盖。
       */
      sessionStatus: (() => {
        const st = sessionStatusMap?.get(m.id);
        if (!st) return null;
        return {
          busyState: st.busyState,
          // 会话生命周期态：前端 presence 在 busyState=idle 但 status=running 时
          // 仍判为「执行中」（团队直聊不写 busy_state，见 sessionStatusBySeat 注释）。
          status: st.status ?? null,
          busySince: st.busySince ? st.busySince.toISOString() : null,
          lastTurnOutcome: st.lastTurnOutcome ?? null,
          // 最近活动时间：空闲态下用它判断「刚出的输出」是否还算新鲜（前端做时间窗）
          lastActivityAt:
            (st.lastActivityAt ?? st.updatedAt ?? null)?.toISOString?.() ??
            null,
          // 后台 shell 任务（只含运行中项；前端用于「后台任务运行中」状态点/横幅）。
          backgroundTasks: parseBackgroundTasks(st.backgroundTasks),
        };
      })(),
      // opencode 原生 agent 选择（null = 用 opencode 默认 agent）——前端成员面板据此
      // 渲染/高亮当前选择；缺此字段会导致「切换后回显丢失」。
      agent: m.agent
        ? {
            id: m.agent.id,
            name: m.agent.name,
            // D1（agent-role-decommission todo 5）：字段名保留 `role`，值改为成员绑定角色
            // 的机器键 `AgentRole.key`（web 以 `ROLE_KEYS.includes(role)`/`toAvatarRole` 消费，
            // 必须是 key 而非展示名 `AgentRole.name`，否则头像配色掉兜底）。未绑角色 → null。
            role: roleKeyOf(m),
          }
        : undefined,
      createdAt: m.createdAt,
    }));
    const userMembers = (team.userMembers ?? []).map((u: any) => ({
      id: u.id,
      userId: u.userId,
      role: u.role,
      joinedAt: u.joinedAt,
      // 用户展示信息（findOne 已 include）；缺省 null 由前端回退 userId。
      user: u.user
        ? {
            id: u.user.id,
            username: u.user.username,
            displayName: u.user.displayName,
            enabled: u.user.enabled,
          }
        : null,
    }));
    const currentTask = (team as any).currentTask ?? null;
    return {
      id: team.id,
      name: team.name,
      description: team.description,
      reuseSession: team.reuseSession,
      managedMode: (team as any).managedMode ?? false,
      currentTaskId: team.currentTaskId ?? null,
      currentTaskTitle: currentTask?.title ?? null,
      currentTaskStatus: currentTask?.status ?? null,
      mainAgentMemberId: (team as any).mainAgentMemberId ?? null,
      // 团队级首选 worker（null = 自动调度）；成员级选择优先于本值（见 worker-dispatcher 两级 resolver）。
      // 缺此字段会让页面上的选择被空值悄悄覆盖（既有陷阱，tasks.service.ts 亦有同形注释）。
      preferredWorkerId: team.preferredWorkerId ?? null,
      // MCP 固定身份（团队级兜底；null = 不固定）。缺此字段会让设置页选择被空值覆盖。
      mcpIdentityUserId: (team as any).mcpIdentityUserId ?? null,
      defaultModelId: (team as any).defaultModelId ?? null,
      maxConcurrentTasks: team.maxConcurrentTasks ?? null,
      activeTaskCount,
      // 团队群聊最近活动时间（ISO 字符串；null = 从未活动）。团队切换器按它排序。
      lastActivityAt: lastActivityAt ? lastActivityAt.toISOString() : null,
      version: team.version,
      createdBy: team.createdBy,
      createdAt: team.createdAt,
      updatedAt: team.updatedAt,
      members,
      userMembers,
    };
  }

  private normalizePageSize(pageSize?: number): number {
    return normalizePageSize(pageSize);
  }
}

export { TEAM_ERRORS };
