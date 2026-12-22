import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { TEAM_MEMBERSHIP_ERRORS } from '../common/guards/team-membership.guard';
import { resyncIdPrefix } from '../common/id-resync';
import { ACTOR_TYPE, EVENT_TYPES } from '../common/constants/event.constants';
import { IdGeneratorService } from '../common/id-generator';
import { TASK_STATUS } from '../common/constants/task.constants';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { CreateIssueDto } from './dto/create-issue.dto';
import { QueryIssuesDto } from './dto/query-issues.dto';
import { TransitionIssueDto } from './dto/transition-issue.dto';
import { UpdateIssueDto } from './dto/update-issue.dto';
import {
  ISSUE_ERRORS,
  ISSUE_PRIORITY,
  ISSUE_PRIORITY_RANK,
  ISSUE_STATUS,
  ISSUE_STATUS_RANK,
  ISSUE_TRANSITIONS,
  IssuePriority,
  IssueStatus,
  IssueTransitionAction,
} from './issues.constants';
import { assertTeamMember } from '../common/team-access';

/** Issue 域主键前缀（15 篇 §2.2：<prefix>_<零填充序号>）。 */
const ISSUE_ID_PREFIX = 'is';

/** issue_activities 主键前缀（is_0000000013：`ia_` 域前缀 + 零填充序号）。 */
const ISSUE_ACTIVITY_ID_PREFIX = 'ia';

/** findMany/findUnique 统一 include（task 标题 + 指派/创建者名，agent/user 二选一 + 操作记录）。 */
const ISSUE_INCLUDE = {
  task: { select: { title: true } },
  assigneeAgent: { select: { name: true } },
  assigneeUser: { select: { username: true } },
  creatorAgent: { select: { name: true } },
  creatorUser: { select: { username: true } },
  activities: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.IssueInclude;

type IssueRow = Prisma.IssueGetPayload<{ include: typeof ISSUE_INCLUDE }>;

/** issue_activities 行（toActivityDtos 输入）。 */
type ActivityRow = Prisma.IssueActivityGetPayload<Record<string, never>>;

/** applyTransition 附加入参（is_0000000013：操作人 + 拒绝原因，transition / transitionByAgent 共用）。 */
interface TransitionActorOpts {
  actorType: string;
  actorId: string | null;
  /** agent 操作时的 tmm_ 成员 id（MCP 路径）。 */
  instanceId?: string | null;
  /** 拒绝原因（action=reject 必填）。 */
  reason?: string;
}

/**
 * Issue 服务（issue-management plan todo 2）。
 *
 * 权限模型（Metis M2/M3）：controller 不挂 AdminGuard/TeamMembershipGuard
 * （:id 会被后者误解析为 taskId → 404），全部成员校验在 service 内完成——
 * 经 issue.taskId → task.teamId 查 team_user_members；MCP 路径（无 userId）
 * 改为校验 Agent 在任务团队（task_agents 未 removed）。
 */
@Injectable()
export class IssuesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idGen: IdGeneratorService,
    private readonly realtime: RealtimeService,
  ) {}

  /** 进程启动：按 `is_`/`ia_` 前缀最大序号对齐 id 生成器（重启续号）。 */
  async onModuleInit(): Promise<void> {
    await resyncIdPrefix(this.prisma.issue, ISSUE_ID_PREFIX, this.idGen);
    await resyncIdPrefix(
      this.prisma.issueActivity,
      ISSUE_ACTIVITY_ID_PREFIX,
      this.idGen,
    );
  }

  /** 用户路径成员校验：任务存在（404）→ 调用者是任务所属团队成员（403）。返回任务状态供归档判定。 */
  private async assertTaskMember(
    taskId: string,
    userId: string,
  ): Promise<{ status: string }> {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true, status: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: ISSUE_ERRORS.ISSUE_TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    const member = await (this.prisma as any).teamUserMember.findUnique({
      where: { teamId_userId: { teamId: task.teamId, userId } },
      select: { id: true },
    });
    if (!member) {
      throw new ForbiddenException({
        code: TEAM_MEMBERSHIP_ERRORS.NOT_MEMBER,
        message: '您不是该团队成员',
      });
    }
    return task;
  }

  /** 团队路径成员校验（GET /issues teamId 过滤用）：调用者是该团队成员（403 否则）。 */
  private async assertTeamMember(
    teamId: string,
    userId: string,
  ): Promise<void> {
    await assertTeamMember(this.prisma, teamId, userId);
  }

  /**
   * MCP 归属解析助手（统一成员化）：ref 为团队成员 id（tmm_ 前缀）→ 按
   * team_members.id 匹配；否则为模板 agent id（a_ 前缀，存量调用兼容）→
   * 按 team_members.agent_id 匹配（归属经任务 teamId 约束）。返回成员行（含真实
   * 模板 agent id），未命中返回 null。
   * 所有 agent 侧方法（assert/create/findAll/findOne/update/transition）经此前缀分流，
   * 避免散落 startsWith 判断。
   */
  private async resolveMemberInstance(
    teamId: string,
    ref: string | null | undefined,
  ): Promise<{ id: string; agentId: string } | null> {
    // selfInstanceId 已改为可选：缺省时不要抛 TypeError，交给调用方按「不在团队」处理
    if (!ref) return null;
    /**
     * 三种身份前缀（2026-11-17）：
     * - `tmm_`：席位（团队成员行 id）→ 按 id 匹配；
     * - `mbr_`：**平台成员 id** → 按 member_id 匹配（成员与群聊解耦后的主身份）；
     * - 其它（`a_` 等）：模板 agent id → 按 agent_id 匹配（存量调用兼容）。
     */
    const where = ref.startsWith('tmm_')
      ? { teamId, id: ref }
      : ref.startsWith('mbr_')
        ? { teamId, memberId: ref }
        : { teamId, agentId: ref };
    return this.prisma.teamMember.findFirst({
      where,
      select: { id: true, agentId: true },
    });
  }

  /**
   * MCP 路径成员校验（无 userId，Metis B1）：agentRef（团队成员 id tmm_ 前缀或模板
   * agent id，兼容）须是任务所属团队成员。返回任务状态 + 真实
   * 模板 agent id（从成员行解析，供 creatorAgentId 落库）。
   */
  private async assertAgentTaskMember(
    taskId: string,
    agentRef: string,
  ): Promise<{ status: string; agentId: string }> {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: ISSUE_ERRORS.ISSUE_TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    if (!task.teamId) {
      throw new ForbiddenException({
        code: TEAM_MEMBERSHIP_ERRORS.NOT_MEMBER,
        message: 'Agent 不是该任务团队成员',
      });
    }
    const member = await this.resolveMemberInstance(task.teamId, agentRef);
    if (!member) {
      throw new ForbiddenException({
        code: TEAM_MEMBERSHIP_ERRORS.NOT_MEMBER,
        message: 'Agent 不是该任务团队成员',
      });
    }
    return { status: task.status, agentId: member.agentId };
  }

  /**
   * 指派须是任务所属团队成员（400 ASSIGNEE_NOT_IN_TEAM）；null/undefined 跳过。
   * assigneeRef 为成员 id（tmm_ 前缀）→ 按 team_members.id 校验；否则按 agentId 校验
   * （用户路径仍按 Agent 指派，兼容）。前缀分流统一走 resolveMemberInstance。
   */
  private async assertAssigneeInTeam(
    taskId: string,
    assigneeRef?: string | null,
  ): Promise<void> {
    if (!assigneeRef) return;
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    const member =
      task?.teamId != null
        ? await this.resolveMemberInstance(task.teamId, assigneeRef)
        : null;
    if (!member) {
      throw new BadRequestException({
        code: ISSUE_ERRORS.ASSIGNEE_NOT_IN_TEAM,
        message: '指派 Agent 不在任务团队中',
      });
    }
  }

  /** 查 issue（404 若不存在或已软删），返回含关联的完整行。 */
  private async findIssue(id: string): Promise<IssueRow> {
    const issue = await this.prisma.issue.findUnique({
      where: { id },
      include: ISSUE_INCLUDE,
    });
    if (!issue || issue.deletedAt) {
      throw new NotFoundException({
        code: ISSUE_ERRORS.ISSUE_NOT_FOUND,
        message: `Issue ${id} 不存在`,
      });
    }
    return issue;
  }

  /** POST /issues：任务成员建 issue（createdBy=userId）。 */
  async create(userId: string, dto: CreateIssueDto) {
    const task = await this.assertTaskMember(dto.taskId, userId);
    if (task.status === TASK_STATUS.archived) {
      throw new ConflictException({
        code: ISSUE_ERRORS.ISSUE_TASK_ARCHIVED,
        message: '任务已归档，不可创建 issue',
      });
    }
    await this.assertAssigneeInTeam(
      dto.taskId,
      dto.assigneeInstanceId ?? dto.assigneeAgentId,
    );

    const issue = await this.prisma.$transaction(async (tx) => {
      const created = await tx.issue.create({
        data: {
          id: await this.idGen.nextId(ISSUE_ID_PREFIX),
          taskId: dto.taskId,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          status: ISSUE_STATUS.open,
          priority: dto.priority ?? ISSUE_PRIORITY.medium,
          tags: (dto.tags ?? []) as Prisma.InputJsonValue,
          assigneeAgentId: dto.assigneeAgentId ?? null,
          assigneeInstanceId: dto.assigneeInstanceId ?? null,
          assigneeUserId: dto.assigneeUserId ?? null,
          createdBy: userId,
          creatorAgentId: null,
        },
      });
      await this.recordActivity(tx, {
        issueId: created.id,
        action: 'create',
        actorType: ACTOR_TYPE.user,
        actorId: userId,
      });
      return created;
    });
    const result = await this.toIssueDto(
      await this.prisma.issue.findUnique({
        where: { id: issue.id },
        include: ISSUE_INCLUDE,
      }),
    );
    await this.notifyIssueChanged({
      taskId: result.taskId,
      issueId: result.id,
      action: 'create',
      status: result.status,
      actorType: ACTOR_TYPE.user,
      actorId: userId,
    });
    return result;
  }

  /**
   * MCP 专用创建：无 userId；agentRef 为调用方团队成员 id（tmm_ 前缀，platform-mcp
   * 传 selfInstanceId）或模板 agent id（存量兼容）。creatorAgentId 落真实模板 agent id
   * （从实例行解析，非实例 id——外键指向 agents 表），createdBy 留空（Metis B1）。
   */
  async createByAgent(agentRef: string, taskId: string, dto: CreateIssueDto) {
    if (!agentRef) {
      throw new BadRequestException({
        code: ISSUE_ERRORS.ISSUE_CREATOR_REQUIRED,
        message: 'Agent 创建缺少 creatorAgentId',
      });
    }
    const { status, agentId: creatorAgentId } =
      await this.assertAgentTaskMember(taskId, agentRef);
    if (status === TASK_STATUS.archived) {
      throw new ConflictException({
        code: ISSUE_ERRORS.ISSUE_TASK_ARCHIVED,
        message: '任务已归档，不可创建 issue',
      });
    }
    await this.assertAssigneeInTeam(
      taskId,
      dto.assigneeInstanceId ?? dto.assigneeAgentId,
    );

    const issue = await this.prisma.$transaction(async (tx) => {
      const created = await tx.issue.create({
        data: {
          id: await this.idGen.nextId(ISSUE_ID_PREFIX),
          taskId,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          status: ISSUE_STATUS.open,
          priority: dto.priority ?? ISSUE_PRIORITY.medium,
          tags: (dto.tags ?? []) as Prisma.InputJsonValue,
          assigneeAgentId: dto.assigneeAgentId ?? null,
          assigneeInstanceId: dto.assigneeInstanceId ?? null,
          assigneeUserId: dto.assigneeUserId ?? null,
          createdBy: null,
          creatorAgentId,
        },
      });
      await this.recordActivity(tx, {
        issueId: created.id,
        action: 'create',
        actorType: ACTOR_TYPE.agent,
        actorId: creatorAgentId,
        instanceId: agentRef,
      });
      return created;
    });
    const result = await this.toIssueDto(
      await this.prisma.issue.findUnique({
        where: { id: issue.id },
        include: ISSUE_INCLUDE,
      }),
    );
    await this.notifyIssueChanged({
      taskId: result.taskId,
      issueId: result.id,
      action: 'create',
      status: result.status,
      actorType: ACTOR_TYPE.agent,
      actorId: agentRef,
    });
    return result;
  }

  /**
   * GET /issues：taskId 或 teamId 二选一过滤（均缺 → 400）+ status/priority/assigneeAgentId
   * 筛选 + 排序（createdAt/priority/status + asc/desc）+ 分页（不含软删）。
   */
  async findAll(query: QueryIssuesDto, userId: string) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder: 'asc' | 'desc' = query.sortOrder ?? 'desc';
    let where: Prisma.IssueWhereInput = { deletedAt: null };
    if (query.taskId) {
      await this.assertTaskMember(query.taskId, userId);
      where.taskId = query.taskId;
    } else if (query.teamId) {
      await this.assertTeamMember(query.teamId, userId);
      where.task = { teamId: query.teamId };
    } else {
      throw new BadRequestException({
        code: ISSUE_ERRORS.ISSUE_FILTER_REQUIRED,
        message: '缺少过滤条件：taskId 或 teamId 至少提供一个',
      });
    }
    where = {
      ...where,
      ...(query.status ? { status: query.status } : {}),
      ...(query.priority ? { priority: query.priority } : {}),
      ...(query.assigneeAgentId
        ? { assigneeAgentId: query.assigneeAgentId }
        : {}),
    };

    const skip = (page - 1) * pageSize;
    let total: number;
    let rows: IssueRow[];
    if (sortBy === 'priority' || sortBy === 'status') {
      // priority/status 是业务权重（high>medium>low / open>…>rejected），不能按字母序；
      // 先取轻量元数据在应用层排序分页，再按页内 id 取完整 DTO（单任务几百条成本可控）。
      const [count, refs] = await Promise.all([
        this.prisma.issue.count({ where }),
        this.prisma.issue.findMany({
          where,
          select: {
            id: true,
            priority: true,
            status: true,
            createdAt: true,
          },
        }),
      ]);
      total = count;
      const sortedRefs = this.sortIssueRefs(refs, sortBy, sortOrder);
      const pageIds = sortedRefs.slice(skip, skip + pageSize).map((r) => r.id);
      if (pageIds.length === 0) {
        rows = [];
      } else {
        const pageRows = await this.prisma.issue.findMany({
          where: { id: { in: pageIds } },
          include: ISSUE_INCLUDE,
        });
        const byId = new Map(pageRows.map((r) => [r.id, r]));
        rows = pageIds
          .map((id) => byId.get(id))
          .filter((r): r is IssueRow => !!r);
      }
    } else {
      const [count, found] = await this.prisma.$transaction([
        this.prisma.issue.count({ where }),
        this.prisma.issue.findMany({
          where,
          include: ISSUE_INCLUDE,
          orderBy: { createdAt: sortOrder },
          skip,
          take: pageSize,
        }),
      ]);
      total = count;
      rows = found;
    }

    return {
      items: await Promise.all(rows.map((row) => this.toIssueDto(row))),
      total,
      page,
      pageSize,
    };
  }

  /** 按优先级/状态业务权重排序（createdAt 做稳定次级键，最后以 id 兜底）。 */
  private sortIssueRefs(
    refs: Array<{
      id: string;
      priority?: string | null;
      status: string;
      createdAt: Date;
    }>,
    sortBy: 'priority' | 'status',
    sortOrder: 'asc' | 'desc',
  ): Array<{
    id: string;
    priority?: string | null;
    status: string;
    createdAt: Date;
  }> {
    const dir = sortOrder === 'asc' ? 1 : -1;
    const rankOf = (r: {
      priority?: string | null;
      status: string;
    }): number => {
      if (sortBy === 'priority') {
        const key = (r.priority ?? ISSUE_PRIORITY.medium) as IssuePriority;
        return ISSUE_PRIORITY_RANK[key] ?? 99;
      }
      return ISSUE_STATUS_RANK[r.status as IssueStatus] ?? 99;
    };
    return [...refs].sort((a, b) => {
      const rankDiff = rankOf(a) - rankOf(b);
      if (rankDiff !== 0) return rankDiff * dir;
      const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });
  }

  /** GET /issues/:id：详情（含 task 标题/指派/创建者名）。 */
  async findOne(id: string, userId: string) {
    const issue = await this.findIssue(id);
    await this.assertTaskMember(issue.taskId, userId);
    return this.toIssueDto(issue);
  }

  /** PATCH /issues/:id：编辑 title/description/tags/assignee（assignee 变更重新团队校验）。 */
  async update(id: string, userId: string, dto: UpdateIssueDto) {
    const issue = await this.findIssue(id);
    await this.assertTaskMember(issue.taskId, userId);
    if (dto.assigneeInstanceId !== undefined) {
      await this.assertAssigneeInTeam(issue.taskId, dto.assigneeInstanceId);
    }
    if (dto.assigneeAgentId !== undefined) {
      await this.assertAssigneeInTeam(issue.taskId, dto.assigneeAgentId);
    }

    const data = this.buildUpdateData(dto);

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.issue.update({
        where: { id },
        data,
        include: ISSUE_INCLUDE,
      });
      await this.recordActivity(tx, {
        issueId: id,
        action: 'update',
        actorType: ACTOR_TYPE.user,
        actorId: userId,
      });
      return u;
    });
    const result = await this.toIssueDto(updated);
    await this.notifyIssueChanged({
      taskId: result.taskId,
      issueId: result.id,
      action: 'update',
      status: result.status,
      actorType: ACTOR_TYPE.user,
      actorId: userId,
    });
    return result;
  }

  /**
   * POST /issues/:id/transition：状态流转（用户/MCP 共用核心）。
   * 迁移表驱动（from 不匹配 → 409 ISSUE_INVALID_TRANSITION；已处目标态幂等 200）；
   * 时间戳语义：resolve 置 resolvedAt、close 置 closedAt、reopen 清两者、reject 清 resolvedAt。
   */
  async transition(id: string, userId: string, dto: TransitionIssueDto) {
    const issue = await this.findIssue(id);
    await this.assertTaskMember(issue.taskId, userId);
    return this.applyTransition(issue, dto.action as IssueTransitionAction, {
      actorType: ACTOR_TYPE.user,
      actorId: userId,
      reason: dto.reason,
    });
  }

  /**
   * 状态流转核心（transition / transitionByAgent 共用）：成员校验已由调用方完成。
   * 幂等（已处目标态直接返回当前 DTO）+ 非法迁移 409 + 时间戳语义
   * + 操作记录（issue_activities，事务内随变更落库）。
   * reject 语义（is_0000000013）：in_progress → rejected 独立态，必填 reason；
   * reopen 支持 closed/rejected → open（清 rejectedAt/rejectReason）。
   */
  private async applyTransition(
    issue: IssueRow,
    action: IssueTransitionAction,
    opts?: TransitionActorOpts,
  ) {
    const { from, to } = ISSUE_TRANSITIONS[action];
    const fromStatuses = Array.isArray(from) ? from : [from];
    if (issue.status === to) {
      return this.toIssueDto(issue);
    }
    if (!(fromStatuses as readonly string[]).includes(issue.status)) {
      throw new ConflictException({
        code: ISSUE_ERRORS.ISSUE_INVALID_TRANSITION,
        message: 'Issue 状态流转不合法',
        details: {
          action,
          from: fromStatuses,
          to,
          current: issue.status,
        },
      });
    }
    if (action === 'reject' && !opts?.reason?.trim()) {
      throw new BadRequestException({
        code: ISSUE_ERRORS.ISSUE_REJECT_REASON_REQUIRED,
        message: '拒绝处理时必须填写拒绝原因',
      });
    }

    const now = new Date();
    const data: Prisma.IssueUncheckedUpdateInput = { status: to };
    if (action === 'resolve') {
      data.resolvedAt = now;
    } else if (action === 'close') {
      data.closedAt = now;
    } else if (action === 'reopen') {
      data.resolvedAt = null;
      data.closedAt = null;
      data.rejectReason = null;
      data.rejectedAt = null;
    } else if (action === 'reject') {
      data.rejectReason = opts?.reason?.trim() ?? null;
      data.rejectedAt = now;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.issue.update({
        where: { id: issue.id },
        data,
        include: ISSUE_INCLUDE,
      });
      await this.recordActivity(tx, {
        issueId: issue.id,
        action: 'transition',
        fromStatus: issue.status,
        toStatus: to,
        actorType: opts?.actorType ?? ACTOR_TYPE.user,
        actorId: opts?.actorId ?? null,
        instanceId: opts?.instanceId ?? null,
        metadata:
          action === 'reject' && opts?.reason
            ? { reason: opts.reason }
            : undefined,
      });
      return u;
    });
    const result = await this.toIssueDto(updated);
    await this.notifyIssueChanged({
      taskId: result.taskId,
      issueId: result.id,
      action: 'transition',
      fromStatus: issue.status,
      status: to,
      actorType: opts?.actorType ?? ACTOR_TYPE.user,
      actorId: opts?.actorId ?? null,
    });
    return result;
  }

  /** DELETE /issues/:id：软删（deletedAt=now，GET 列表/详情不可见）。 */
  async remove(id: string, userId: string) {
    const issue = await this.findIssue(id);
    await this.assertTaskMember(issue.taskId, userId);
    await this.prisma.issue.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    return { id, deleted: true };
  }

  // ---------------------------------------------------------------------------
  // MCP 专用方法（platform-mcp issue_* 工具，无 userId，Metis B1/B2）：
  // 归属校验 = agent 须在任务团队（assertAgentTaskMember）+ issue 属于该 taskId。
  // ---------------------------------------------------------------------------

  /**
   * MCP 专用列表：agentRef（成员 id tmm_ 或模板 agent id）在任务团队 → 返回该任务
   * 全部 issue 的 DTO 数组
   * （status 可选过滤，不含软删；对齐 findAll 的筛选语义，无分页——MCP 模型直读）。
   */
  async findAllByAgent(agentRef: string, taskId: string, status?: string) {
    await this.assertAgentTaskMember(taskId, agentRef);
    const where: Prisma.IssueWhereInput = {
      taskId,
      deletedAt: null,
      ...(status ? { status } : {}),
    };
    const rows = await this.prisma.issue.findMany({
      where,
      include: ISSUE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(rows.map((row) => this.toIssueDto(row)));
  }

  /** MCP 专用详情：issue 属于该 taskId（404 否则）→ agentRef 在任务团队（403 否则）。 */
  async findOneByAgent(agentRef: string, taskId: string, issueId: string) {
    const issue = await this.findIssue(issueId);
    this.assertIssueInTask(issue, taskId);
    await this.assertAgentTaskMember(taskId, agentRef);
    return this.toIssueDto(issue);
  }

  /** MCP 专用更新：校验同 findOneByAgent；assigneeInstanceId/assigneeAgentId 变更重新团队校验。 */
  async updateByAgent(
    agentRef: string,
    taskId: string,
    issueId: string,
    dto: UpdateIssueDto,
  ) {
    const issue = await this.findIssue(issueId);
    this.assertIssueInTask(issue, taskId);
    await this.assertAgentTaskMember(taskId, agentRef);
    if (dto.assigneeInstanceId !== undefined) {
      await this.assertAssigneeInTeam(taskId, dto.assigneeInstanceId);
    }
    if (dto.assigneeAgentId !== undefined) {
      await this.assertAssigneeInTeam(taskId, dto.assigneeAgentId);
    }

    const data = this.buildUpdateData(dto);
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.issue.update({
        where: { id: issueId },
        data,
        include: ISSUE_INCLUDE,
      });
      await this.recordActivity(tx, {
        issueId,
        action: 'update',
        actorType: ACTOR_TYPE.agent,
        actorId: agentRef,
        instanceId: agentRef,
      });
      return u;
    });
    const result = await this.toIssueDto(updated);
    await this.notifyIssueChanged({
      taskId: result.taskId,
      issueId: result.id,
      action: 'update',
      status: result.status,
      actorType: ACTOR_TYPE.agent,
      actorId: agentRef,
    });
    return result;
  }

  /** MCP 专用状态流转：校验同 findOneByAgent；核心复用 applyTransition（reject 时 reason 必填）。 */
  async transitionByAgent(
    agentRef: string,
    taskId: string,
    issueId: string,
    action: IssueTransitionAction,
    reason?: string,
  ) {
    const issue = await this.findIssue(issueId);
    this.assertIssueInTask(issue, taskId);
    await this.assertAgentTaskMember(taskId, agentRef);
    return this.applyTransition(issue, action, {
      actorType: ACTOR_TYPE.agent,
      actorId: agentRef,
      instanceId: agentRef,
      reason,
    });
  }

  /** issue 不属于指定任务 → 404（防跨任务越权读取/操作）。 */
  private assertIssueInTask(issue: IssueRow, taskId: string): void {
    if (issue.taskId !== taskId) {
      throw new NotFoundException({
        code: ISSUE_ERRORS.ISSUE_NOT_FOUND,
        message: `Issue ${issue.id} 不属于任务 ${taskId}`,
      });
    }
  }

  /** PATCH 字段组装（update / updateByAgent 共用）：title trim、description 空串归一 null。 */
  private buildUpdateData(
    dto: UpdateIssueDto,
  ): Prisma.IssueUncheckedUpdateInput {
    const data: Prisma.IssueUncheckedUpdateInput = {};
    if (dto.title !== undefined) {
      data.title = dto.title.trim();
    }
    if (dto.description !== undefined) {
      data.description = dto.description?.trim() || null;
    }
    if (dto.tags !== undefined) {
      data.tags = dto.tags as Prisma.InputJsonValue;
    }
    if (dto.priority !== undefined) {
      data.priority = dto.priority;
    }
    if (dto.assigneeAgentId !== undefined) {
      data.assigneeAgentId = dto.assigneeAgentId;
    }
    if (dto.assigneeInstanceId !== undefined) {
      data.assigneeInstanceId = dto.assigneeInstanceId;
    }
    if (dto.assigneeUserId !== undefined) {
      data.assigneeUserId = dto.assigneeUserId;
    }
    return data;
  }

  /** Issue DTO（含 task 标题 + 指派/创建者名，agent/user 二选一 + 拒绝信息 + 操作记录）。 */
  private async toIssueDto(row: IssueRow) {
    return {
      id: row.id,
      taskId: row.taskId,
      taskTitle: row.task?.title ?? null,
      title: row.title,
      description: row.description,
      status: row.status,
      priority: row.priority ?? ISSUE_PRIORITY.medium,
      tags: this.toTags(row.tags),
      assigneeAgentId: row.assigneeAgentId,
      assigneeAgentName: row.assigneeAgent?.name ?? null,
      assigneeInstanceId: row.assigneeInstanceId,
      assigneeUserId: row.assigneeUserId,
      assigneeUserName: row.assigneeUser?.username ?? null,
      creatorAgentId: row.creatorAgentId,
      creatorAgentName: row.creatorAgent?.name ?? null,
      creatorUserId: row.createdBy,
      creatorUserName: row.creatorUser?.username ?? null,
      createdAt: row.createdAt.toISOString(),
      resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      closedAt: row.closedAt ? row.closedAt.toISOString() : null,
      rejectReason: row.rejectReason ?? null,
      rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
      activities: await this.toActivityDtos(row.activities ?? []),
    };
  }

  /** 操作记录 DTO（含操作人展示名：user → username；agent → 实例别名 / agent 名）。 */
  private async toActivityDtos(rows: ActivityRow[]): Promise<
    {
      id: string;
      issueId: string;
      action: string;
      fromStatus: string | null;
      toStatus: string | null;
      actorType: string;
      actorId: string | null;
      instanceId: string | null;
      actorName: string;
      metadata: Prisma.JsonValue | null;
      createdAt: string;
    }[]
  > {
    if (rows.length === 0) return [];
    const userIds = new Set<string>();
    const instanceIds = new Set<string>();
    const agentIds = new Set<string>();
    for (const a of rows) {
      if (a.actorType === ACTOR_TYPE.user) {
        if (a.actorId) userIds.add(a.actorId);
      } else if (a.actorType === ACTOR_TYPE.agent) {
        if (a.instanceId) instanceIds.add(a.instanceId);
        else if (a.actorId) agentIds.add(a.actorId);
      }
    }
    const [users, teamMembers, agents] = await Promise.all([
      userIds.size > 0
        ? this.prisma.user.findMany({
            where: { id: { in: [...userIds] } },
            select: { id: true, username: true },
          })
        : [],
      instanceIds.size > 0
        ? this.prisma.teamMember.findMany({
            where: { id: { in: [...instanceIds] } },
            include: { agent: { select: { name: true } } },
          })
        : [],
      agentIds.size > 0
        ? this.prisma.agent.findMany({
            where: { id: { in: [...agentIds] } },
            select: { id: true, name: true },
          })
        : [],
    ]);
    const userMap = new Map(
      users.map((u) => [u.id, u.username] as [string, string]),
    );
    const instMap = new Map(
      teamMembers.map(
        (t) => [t.id, t.alias ?? t.agent.name] as [string, string],
      ),
    );
    const agentMap = new Map(
      agents.map((a) => [a.id, a.name] as [string, string]),
    );
    return rows.map((a) => ({
      id: a.id,
      issueId: a.issueId,
      action: a.action,
      fromStatus: a.fromStatus,
      toStatus: a.toStatus,
      actorType: a.actorType,
      actorId: a.actorId,
      instanceId: a.instanceId,
      actorName: this.resolveActivityActorName(a, userMap, instMap, agentMap),
      metadata: a.metadata,
      createdAt: a.createdAt.toISOString(),
    }));
  }

  /** 操作人展示名解析（agent 实例优先别名；user 用 username；未命中回退 actorId）。 */
  private resolveActivityActorName(
    a: ActivityRow,
    userMap: Map<string, string>,
    instMap: Map<string, string>,
    agentMap: Map<string, string>,
  ): string {
    if (a.actorType === ACTOR_TYPE.user) {
      return userMap.get(a.actorId ?? '') ?? a.actorId ?? '';
    }
    if (a.actorType === ACTOR_TYPE.agent) {
      if (a.instanceId) return instMap.get(a.instanceId) ?? a.actorId ?? '';
      return agentMap.get(a.actorId ?? '') ?? a.actorId ?? '';
    }
    return '';
  }

  /**
   * issue 变更广播（is_0000000020：右侧面板实时刷新）。
   * 先落库后转发（08 篇 §7.3），task scope → 任务页 use-realtime 收到后失效 issue 缓存。
   */
  private async notifyIssueChanged(payload: {
    taskId: string;
    issueId: string;
    action: string;
    status: string;
    fromStatus?: string | null;
    actorType: string;
    actorId?: string | null;
  }): Promise<void> {
    await this.realtime.broadcast(
      EVENT_TYPES.ISSUE_CHANGED,
      {
        taskId: payload.taskId,
        issueId: payload.issueId,
        action: payload.action,
        fromStatus: payload.fromStatus ?? null,
        status: payload.status,
        actorType: payload.actorType,
        actorId: payload.actorId ?? null,
      },
      { type: 'task', id: payload.taskId },
    );
  }

  /** 操作记录落库（事务内随主变更写 issue_activities，create/update/transition 共用）。 */
  private async recordActivity(
    tx: Prisma.TransactionClient,
    data: {
      issueId: string;
      action: string;
      fromStatus?: string | null;
      toStatus?: string | null;
      actorType: string;
      actorId?: string | null;
      instanceId?: string | null;
      metadata?: Prisma.InputJsonValue;
    },
  ): Promise<void> {
    await tx.issueActivity.create({
      data: {
        id: await this.idGen.nextId(ISSUE_ACTIVITY_ID_PREFIX),
        issueId: data.issueId,
        action: data.action,
        fromStatus: data.fromStatus ?? null,
        toStatus: data.toStatus ?? null,
        actorType: data.actorType,
        actorId: data.actorId ?? null,
        instanceId: data.instanceId ?? null,
        metadata: data.metadata,
      },
    });
  }

  /** tags Json 列解析为字符串数组（非字符串元素忽略）。 */
  private toTags(tags: Prisma.JsonValue | null): string[] {
    if (!Array.isArray(tags)) return [];
    return tags.filter((t): t is string => typeof t === 'string');
  }

  private normalizePageSize(pageSize?: number): number {
    return normalizePageSize(pageSize);
  }
}
