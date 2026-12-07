import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Trigger } from '@prisma/client';
import {
  TRIGGER_API_ERRORS,
  TRIGGER_KIND,
  TRIGGER_KIND_LABEL,
  TRIGGER_SOURCE,
  triggerSourceOf,
  type TriggerSource,
} from '../common/constants/trigger.constants';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePage, normalizePageSize } from '../common/pagination';
import { roleKeyOf } from '../common/agent-role-label';
import { TRIGGER_STATUS } from './trigger.service';
import { QueryTriggersDto } from './dto/query-triggers.dto';

/** GET/DELETE /triggers 调用方上下文（全局 JwtAuthGuard 填充 request.user）。 */
export interface TriggerViewer {
  id: string;
}

/**
 * 触发器列表项：行字段白名单 + `source` 派生。
 * payload/dedupKey/guardKey/intervalMs 等执行细节不外泄（最小暴露）。
 */
export interface TriggerListItem {
  id: string;
  kind: string;
  status: string;
  dueAt: Date | null;
  nextFireAt: Date | null;
  scopeType: string | null;
  scopeId: string | null;
  ownerInstanceId: string | null;
  fireCount: number;
  skipReason: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: Date;
  source: TriggerSource;
  display: TriggerDisplay;
}

/**
 * 列表项人类可读展示（triggers-display，一次列表请求内批量解析、内存 join）。
 * 缺失引用一律降级为 `rawId（已删除）`，永不抛错、永不 500 列表。
 */
export interface TriggerDisplay {
  scopeLabel: string;
  scopeTeam: string | null;
  ownerLabel: string;
  taskLabel: string | null;
  /** 列表用短描述（长文本截断）。 */
  description: string;
  /** 详情用完整内容（目前仅 hook 行有超长原文；缺省回退 description）。 */
  descriptionFull?: string;
  /** 触发机制（前端 Tab / 详情分组依据）。 */
  mechanism: 'once' | 'repeat' | 'condition' | 'system';
  /** 触发机制中文名（一次性定时 / 周期定时 / 条件触发 / 系统自动）。 */
  mechanismLabel: string;
  /** 何时触发的人话（「每天 09:00（北京时间）」等）。 */
  scheduleText: string;
  /** 谁设置的（注册 hook 的 Agent / 系统）。 */
  creatorLabel: string;
  /** 触发后消息发给谁（目标席位名称）。 */
  recipientLabel: string;
  /** 触发后消息发到哪个群聊。 */
  recipientChannel: string | null;
  /** 重复次数说明（一次性为 null）。 */
  repeatText: string | null;
}

/* 展示富化上下文（一次列表请求内批量 join 的内存投影）。 */
interface MemberView {
  id: string;
  alias: string | null;
  agent: { name: string } | null;
  role: { key: string; name: string } | null;
}
interface TeamView {
  id: string;
  name: string;
}
interface ChannelView {
  id: string;
  type: string;
  team: TeamView | null;
}
interface TaskView {
  id: string;
  title: string;
  team: TeamView | null;
}
interface HookView {
  id: string;
  wakeText: string;
  kind: string;
  target: unknown;
  ownerInstanceId: string;
  repeatIntervalMs: number | null;
  repeatMaxFires: number | null;
  dueAt: Date | null;
  fireCount: number;
  status: string;
}
interface DisplayCtx {
  teams: Map<string, TeamView>;
  channels: Map<string, ChannelView>;
  tasks: Map<string, TaskView>;
  members: Map<string, MemberView>;
  sessions: Map<string, { id: string; teamMemberId: string | null }>;
  hooks: Map<string, HookView>;
  receipts: Map<string, { id: string; summary: string }>;
  issues: Map<string, { id: string; title: string }>;
}

/** 已删除标记（缺失引用的统一降级后缀，行内保留 raw id 可追查）。 */
const DELETED_MARK = '（已删除）';

/** 已终态：cancel 幂等直返当前行（200，不重写 fired/cancelled 历史）。 */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set<string>([
  TRIGGER_STATUS.CANCELLED,
  TRIGGER_STATUS.FIRED,
]);

/**
 * 触发器只读列表 + 取消（trigger-unification todo-22，/system/triggers 与
 * 团队会话触发 Tab 的 REST 底座）。
 *
 * 鉴权（计划锁定决策 5：取消必须服务端复核 owner/admin，UI 隐藏不算权限）：
 * - 列表：admin 看全局；成员必须带 `teamId`（缺失 → 403
 *   TRIGGER_TEAM_SCOPE_REQUIRED，fail closed），且仅返回归属该团队的行；
 *   非该团队成员带其 teamId → 空集（对齐 chat 频道列表“不泄漏存在性”惯例）。
 * - 取消：行不存在 → 404；admin 全放行；成员仅可取消本团队的 agent 项
 *   （hook_fire/hook_poll），系统项只读 → 403 TRIGGER_SYSTEM_READONLY，
 *   跨团队 → 403 TRIGGER_FORBIDDEN。
 *
 * 归属说明：REST JWT 身份是 userId，无法与 `tmm_` 级 ownerInstanceId 逐字
 * 相等（逐字 owner 复核归 MCP hook_cancel，见 todo-12，其 callerId 即 tmm_）。
 * REST 侧的所有权域 = 触发器归属团队，服务端经 team_user_members /
 * team_members / payload.teamId / task 归属多路解析，不信任客户端传参。
 */
@Injectable()
export class TriggersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * GET /triggers：过滤 + 分页 {items, total, page, pageSize}
   *（对齐 tools.findAll/memories.findAll 契约与 normalize 口径）。
   */
  async findAll(query: QueryTriggersDto = {}, viewer: TriggerViewer) {
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const where = await this.buildWhere(query, viewer);
    if (where === null) {
      return { items: [], total: 0, page, pageSize };
    }
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.trigger.count({ where }),
      this.prisma.trigger.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const displays = await this.enrichDisplays(rows as Trigger[]);
    return {
      items: (rows as Trigger[]).map((row, i) => this.toItem(row, displays[i])),
      total,
      page,
      pageSize,
    };
  }

  /**
   * DELETE /triggers/:id：取消（status→cancelled）。
   * 已 cancelled/fired → 200 直返当前态（幂等，不抛 500/409，不重写终态）；
   * 其余状态 → 置 cancelled 后返回。
   */
  async cancelForUser(id: string, viewer: TriggerViewer) {
    const row = (await this.prisma.trigger.findUnique({
      where: { id },
    })) as Trigger | null;
    if (!row) {
      throw new NotFoundException({
        code: TRIGGER_API_ERRORS.TRIGGER_NOT_FOUND,
        message: `触发器 ${id} 不存在`,
      });
    }
    if (!(await this.isPlatformAdmin(viewer))) {
      await this.assertMemberCancellable(row, viewer);
    }
    if (TERMINAL_STATUSES.has(row.status)) {
      const [display] = await this.enrichDisplays([row]);
      return this.toItem(row, display);
    }
    const updated = (await this.prisma.trigger.update({
      where: { id },
      data: {
        status: TRIGGER_STATUS.CANCELLED,
        skipReason: '手动取消（用户在触发器页面操作）',
      },
    })) as Trigger;
    // hook_fire 行：同步把配对 hook 标 cancelled。否则 trigger-reconciler
    // direction-a 会把「fire 终态 + hook pending」判为孤儿并重挂 fire 行，
    // 页面上的取消对 hook 形同虚设（周期 hook 更会继续唤醒）。
    // 老测试 mock / 老库无 hook delegate 时跳过，不影响 trigger 取消本身。
    if (row.kind === TRIGGER_KIND.HOOK_FIRE) {
      try {
        const hookId = (row.payload as { hookId?: unknown } | null)?.hookId;
        if (typeof hookId === 'string' && hookId) {
          await this.prisma.hook?.updateMany({
            where: { id: hookId, status: TRIGGER_STATUS.PENDING },
            data: { status: TRIGGER_STATUS.CANCELLED },
          });
        }
      } catch {
        // 观测缺口可容忍：handler 侧 status 校验保证已取消的 hook 永不唤醒。
      }
    }
    const [display] = await this.enrichDisplays([updated]);
    return this.toItem(updated, display);
  }

  /**
   * 列表 where 构建（服务端授权核心）。
   * admin → 全局过滤；成员 → teamId 必填 + 行归属约束；非成员 → null（空集）。
   */
  private async buildWhere(
    query: QueryTriggersDto,
    viewer: TriggerViewer,
  ): Promise<Prisma.TriggerWhereInput | null> {
    const scalar: Prisma.TriggerWhereInput = {
      scopeType: query.scopeType ? { equals: query.scopeType } : undefined,
      scopeId: query.scopeId ? { equals: query.scopeId } : undefined,
      status: query.status ? { equals: query.status } : undefined,
      kind: query.kind ? { equals: query.kind } : undefined,
    };
    // payload JSON 双条件（teamId/taskId）必须各自独立子句——同 key 会覆盖，
    // 故一律走 AND 数组；path 须 `$.` 前缀（MySQL JSON_EXTRACT 口径，
    // 无前缀报 3143 Invalid JSON path，见 todo-22 live 证据）。
    const payloadAnd: Prisma.TriggerWhereInput[] = [];
    if (query.taskId) {
      payloadAnd.push({ payload: { path: '$.taskId', equals: query.taskId } });
    }
    if (await this.isPlatformAdmin(viewer)) {
      if (query.teamId) {
        // 与成员视角同口径：团队归属 = scope 直标 team / payload.teamId /
        // owner 所在团队。此前 admin 只匹配 payload.teamId，导致 scopeType=team
        // 的会话静默看门狗等行在会话页按团队查时整类丢失。
        return {
          ...scalar,
          OR: await this.teamAttributionOr(query.teamId),
          ...(payloadAnd.length > 0 ? { AND: payloadAnd } : {}),
        };
      }
      return {
        ...scalar,
        ...(payloadAnd.length > 0 ? { AND: payloadAnd } : {}),
      };
    }
    if (!query.teamId) {
      throw new ForbiddenException({
        code: TRIGGER_API_ERRORS.TRIGGER_TEAM_SCOPE_REQUIRED,
        message: '成员查看触发器列表必须带 teamId（全局列表仅管理员可见）',
      });
    }
    if (!(await this.isTeamMember(query.teamId, viewer.id))) {
      return null;
    }
    if (query.taskId) {
      payloadAnd.push({ payload: { path: '$.taskId', equals: query.taskId } });
    }
    return {
      ...scalar,
      OR: await this.teamAttributionOr(query.teamId),
      ...(payloadAnd.length > 0 ? { AND: payloadAnd } : {}),
    };
  }

  /**
   * 行归属团队的多路 OR（与 resolveTriggerTeam 同口径的 SQL 版）：
   * scope 直标 team → payload.teamId → owner 所在团队。
   * payload.taskId→task 归属仅 DELETE 逐行解析（LIST 不做全表 task join）。
   */
  private async teamAttributionOr(
    teamId: string,
  ): Promise<Prisma.TriggerWhereInput[]> {
    const or: Prisma.TriggerWhereInput[] = [
      { scopeType: 'team', scopeId: teamId },
      { payload: { path: '$.teamId', equals: teamId } },
      // 会话静默看门狗等 durable 行把归属写在 payload.scope = "team:<id>" 里，
      // scope_type/scope_id 均为 NULL——缺这一路整类行在团队查询中消失。
      { payload: { path: '$.scope', equals: `team:${teamId}` } },
    ];
    const memberIds = await this.teamInstanceIds(teamId);
    if (memberIds.length > 0) {
      or.push({ ownerInstanceId: { in: memberIds } });
    }
    return or;
  }

  /**
   * 成员取消复核（assertWorkerTask/Team 同风格：维度内精确匹配，无回退）。
   * 系统项成员一律 403；agent 项要求调用者是行归属团队成员，否则 403。
   */
  private async assertMemberCancellable(
    row: Trigger,
    viewer: TriggerViewer,
  ): Promise<void> {
    if (triggerSourceOf(row.kind) === TRIGGER_SOURCE.SYSTEM) {
      throw new ForbiddenException({
        code: TRIGGER_API_ERRORS.TRIGGER_SYSTEM_READONLY,
        message: '系统触发器仅管理员可取消',
      });
    }
    const teamId = await this.resolveTriggerTeam(row);
    if (!teamId || !(await this.isTeamMember(teamId, viewer.id))) {
      throw new ForbiddenException({
        code: TRIGGER_API_ERRORS.TRIGGER_FORBIDDEN,
        message: '仅该触发器归属团队成员或管理员可取消',
      });
    }
  }

  /**
   * 行归属团队解析：scope 直标 → owner 实例所在团队 → payload.teamId →
   * payload.taskId 经任务归属；全空 → null（调用方 fail closed）。
   */
  private async resolveTriggerTeam(row: Trigger): Promise<string | null> {
    if (row.scopeType === 'team' && row.scopeId) {
      return row.scopeId;
    }
    if (row.ownerInstanceId) {
      const member = await this.prisma.teamMember.findUnique({
        where: { id: row.ownerInstanceId },
        select: { teamId: true },
      });
      if (member?.teamId) {
        return member.teamId;
      }
    }
    const payload = row.payload as
      { teamId?: unknown; taskId?: unknown } | null | undefined;
    if (payload && typeof payload.teamId === 'string' && payload.teamId) {
      return payload.teamId;
    }
    if (payload && typeof payload.taskId === 'string' && payload.taskId) {
      const task = await this.prisma.task.findUnique({
        where: { id: payload.taskId },
        select: { teamId: true },
      });
      if (task?.teamId) {
        return task.teamId;
      }
    }
    return null;
  }

  private async isTeamMember(teamId: string, userId: string): Promise<boolean> {
    const hit = await this.prisma.teamUserMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
      select: { id: true },
    });
    return hit !== null;
  }

  private async teamInstanceIds(teamId: string): Promise<string[]> {
    const rows = await this.prisma.teamMember.findMany({
      where: { teamId },
      select: { id: true },
    });
    return (rows ?? []).map((row) => row.id);
  }

  /**
   * 平台管理员判定（复用 AdminGuard 语义，见 users/admin.guard.ts 与
   * tools.service.ts isPlatformAdmin：permissions.all 或 users.manage）。
   */
  private async isPlatformAdmin(viewer: TriggerViewer): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: viewer.id },
      include: { role: true },
    });
    if (!user || !user.enabled) {
      return false;
    }
    const permissions = (user.role.permissions ?? {}) as Record<
      string,
      unknown
    >;
    if (permissions.all === true) {
      return true;
    }
    const usersPerm = permissions.users as { manage?: boolean } | undefined;
    return usersPerm?.manage === true;
  }

  /** 行 → 列表项（字段白名单 + source 唯一映射入口 + display 展示）。 */
  private toItem(row: Trigger, display?: TriggerDisplay): TriggerListItem {
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      dueAt: row.dueAt,
      nextFireAt: row.nextFireAt,
      scopeType: row.scopeType,
      scopeId: row.scopeId,
      ownerInstanceId: row.ownerInstanceId,
      fireCount: row.fireCount,
      skipReason: row.skipReason,
      lastError: row.lastError,
      attempts: row.attempts,
      createdAt: row.createdAt,
      source: triggerSourceOf(row.kind),
      display: display ?? this.fallbackDisplay(row),
    };
  }

  /**
   * display 批量富化（triggers-display）：每页列表共 8 个 `findMany … where
   * id in […]`（teams / channels+team / tasks+team / members+agent /
   * sessions / hooks / receipts / issues），缺席集合直接跳过查询，然后
   * 内存 join 逐行组装。
   * sessions 需先行（其 teamMemberId 合并进 memberIds 后再批量查 members），
   * 其余 7 个并行。任意一步异常 → 整页回退 fallbackDisplay（列表永不 500）。
   * 查询计数/列表调用：count + findMany（1 个 $transaction）+ ≤8 富化 = ≤10，
   * 无 N+1。
   */
  private async enrichDisplays(rows: Trigger[]): Promise<TriggerDisplay[]> {
    try {
      const teamIds = new Set<string>();
      const channelIds = new Set<string>();
      const taskIds = new Set<string>();
      const memberIds = new Set<string>();
      const sessionIds = new Set<string>();
      const hookIds = new Set<string>();
      const receiptIds = new Set<string>();
      const issueIds = new Set<string>();
      const payloads = rows.map((row) => this.payloadOf(row));
      rows.forEach((row, i) => {
        if (row.scopeType === 'team' && row.scopeId) teamIds.add(row.scopeId);
        if (row.scopeType === 'channel' && row.scopeId)
          channelIds.add(row.scopeId);
        if (row.scopeType === 'task' && row.scopeId) taskIds.add(row.scopeId);
        if (row.ownerInstanceId) memberIds.add(row.ownerInstanceId);
        const p = payloads[i];
        for (const key of ['teamId', 'taskId', 'channelId'] as const) {
          const v = p[key];
          if (typeof v === 'string' && v) {
            if (key === 'teamId') teamIds.add(v);
            else if (key === 'taskId') taskIds.add(v);
            else channelIds.add(v);
          }
        }
        for (const key of [
          'toInstanceId',
          'fromInstanceId',
          'teamMemberId',
        ] as const) {
          const v = p[key];
          if (typeof v === 'string' && v) memberIds.add(v);
        }
        const sessionId = p['sessionId'];
        if (typeof sessionId === 'string' && sessionId)
          sessionIds.add(sessionId);
        const hookId = p['hookId'];
        if (typeof hookId === 'string' && hookId) hookIds.add(hookId);
        const receiptId = p['receiptId'];
        if (typeof receiptId === 'string' && receiptId)
          receiptIds.add(receiptId);
        const issueId = p['issueId'];
        if (typeof issueId === 'string' && issueId) issueIds.add(issueId);
        // 会话静默看门狗等 durable 行把归属写在 payload.scope = "team:<id>" /
        // "task:<id>" 字符串里（scope_type/id 为 NULL），纳入批量富化。
        const scope = p['scope'];
        if (typeof scope === 'string' && scope) {
          const [kind, id] = scope.split(':', 2);
          if (kind === 'team' && id) teamIds.add(id);
          else if (kind === 'task' && id) taskIds.add(id);
        }
      });
      // sessions 先行：带 teamMember include（Prisma 内部批处理 join，无 N+1），
      // 解析出的成员 id 合并进 memberIds 后再走 members 批量，ctx 保持扁平形状
      const sessions = await this.inIds<{
        id: string;
        teamMember: {
          id: string;
          alias: string | null;
          agent: { name: string } | null;
          role: { key: string; name: string } | null;
        } | null;
      }>(
        'session',
        {
          id: true,
          teamMember: {
            select: {
              id: true,
              alias: true,
              agent: { select: { name: true } },
              role: { select: { key: true, name: true } },
            },
          },
        },
        sessionIds,
      );
      for (const s of sessions) {
        if (s.teamMember) memberIds.add(s.teamMember.id);
      }
      const [teams, channels, tasks, members, hooks, receipts, issues] =
        await Promise.all([
          this.inIds<{ id: string; name: string }>(
            'team',
            { id: true, name: true },
            teamIds,
          ),
          this.inIds<{
            id: string;
            type: string;
            team: { id: string; name: string } | null;
          }>(
            'chatChannel',
            {
              id: true,
              type: true,
              team: { select: { id: true, name: true } },
            },
            channelIds,
          ),
          this.inIds<{
            id: string;
            title: string;
            team: { id: string; name: string } | null;
          }>(
            'task',
            {
              id: true,
              title: true,
              team: { select: { id: true, name: true } },
            },
            taskIds,
          ),
          this.inIds<{
            id: string;
            alias: string | null;
            agent: { name: string } | null;
            role: { key: string; name: string } | null;
          }>(
            'teamMember',
            {
              id: true,
              alias: true,
              agent: { select: { name: true } },
              role: { select: { key: true, name: true } },
            },
            memberIds,
          ),
          this.inIds<HookView>(
            'hook',
            {
              id: true,
              wakeText: true,
              kind: true,
              target: true,
              ownerInstanceId: true,
              repeatIntervalMs: true,
              repeatMaxFires: true,
              dueAt: true,
              fireCount: true,
              status: true,
            },
            hookIds,
          ),
          this.inIds<{ id: string; summary: string }>(
            'messageReceipt',
            { id: true, summary: true },
            receiptIds,
          ),
          this.inIds<{ id: string; title: string }>(
            'issue',
            { id: true, title: true },
            issueIds,
          ),
        ]);
      const byId = <T extends { id: string }>(list: T[]): Map<string, T> =>
        new Map(list.map((e) => [e.id, e]));
      const ctx: DisplayCtx = {
        teams: byId<{ id: string; name: string }>(teams),
        channels: byId<{
          id: string;
          type: string;
          team: { id: string; name: string } | null;
        }>(channels),
        tasks: byId<{
          id: string;
          title: string;
          team: { id: string; name: string } | null;
        }>(tasks),
        members: byId<{
          id: string;
          alias: string | null;
          agent: { name: string } | null;
          role: { key: string; name: string } | null;
        }>(members),
        sessions: byId<{ id: string; teamMemberId: string | null }>(
          sessions.map((s) => ({
            id: s.id,
            teamMemberId: s.teamMember?.id ?? null,
          })),
        ),
        hooks: byId<HookView>(hooks),
        receipts: byId<{ id: string; summary: string }>(receipts),
        issues: byId<{ id: string; title: string }>(issues),
      };
      return rows.map((row, i) => this.buildDisplay(row, payloads[i], ctx));
    } catch {
      return rows.map((row) => this.fallbackDisplay(row));
    }
  }

  /** 缺席 delegate（旧单测 mock 未挂载）与空集合直接回 []，不抛错。 */
  private async inIds<T>(
    delegate: string,
    select: object,
    ids: Set<string>,
  ): Promise<T[]> {
    if (ids.size === 0) return [];
    try {
      const table = (
        this.prisma as unknown as Record<
          string,
          { findMany?: (args: unknown) => Promise<T[]> } | undefined
        >
      )[delegate];
      if (!table?.findMany) return [];
      return (
        (await table.findMany({
          where: { id: { in: [...ids] } },
          select,
        })) ?? []
      );
    } catch {
      return [];
    }
  }

  private payloadOf(row: Trigger): Record<string, unknown> {
    const p = row.payload as unknown;
    return typeof p === 'object' && p !== null
      ? (p as Record<string, unknown>)
      : {};
  }

  private str(v: unknown): string | null {
    return typeof v === 'string' && v ? v : null;
  }

  private collapse(v: string, max: number): string {
    return v.replace(/\s+/g, ' ').trim().slice(0, max);
  }

  /**
   * 详情用完整内容：不做 120 字截断。
   *
   * 列表的 description 是刻意截断的（长唤醒词会撑爆行），但详情抽屉应能看到全文。
   * 目前只有 hook 行的 wakeText 可能超长（入库上限 2000）；其余类型的人话本身很短，
   * 返回 undefined 让前端回退 description。
   */
  private fullDescriptionOf(
    row: Trigger,
    p: Record<string, unknown>,
    ctx: DisplayCtx,
  ): string | undefined {
    if (
      row.kind !== TRIGGER_KIND.HOOK_FIRE &&
      row.kind !== TRIGGER_KIND.HOOK_POLL
    ) {
      return undefined;
    }
    const hookId = this.str(p['hookId']);
    const hook = hookId ? ctx.hooks.get(hookId) : undefined;
    return hook?.wakeText?.trim() || undefined;
  }

  private kindLabel(kind: string): string {
    return TRIGGER_KIND_LABEL[kind] ?? kind;
  }

  private fallbackDisplay(row: Trigger): TriggerDisplay {
    return {
      scopeLabel: '范围信息不可用',
      scopeTeam: null,
      ownerLabel: '未识别的成员',
      taskLabel: null,
      description: this.kindLabel(row.kind),
      mechanism: this.mechanismOf(row).key,
      mechanismLabel: this.mechanismOf(row).label,
      scheduleText: `一次性 · ${this.formatBeijing(row.dueAt)}`,
      creatorLabel: '系统',
      recipientLabel: '未指定成员',
      recipientChannel: null,
      repeatText: null,
    };
  }

  private buildDisplay(
    row: Trigger,
    p: Record<string, unknown>,
    ctx: DisplayCtx,
  ): TriggerDisplay {
    const taskId = this.str(p['taskId']);
    const teamId = this.str(p['teamId']);
    const channelId = this.str(p['channelId']);
    const scope = this.str(p['scope']);
    const task = taskId ? ctx.tasks.get(taskId) : undefined;
    const payloadTeam = teamId ? ctx.teams.get(teamId) : undefined;
    const channel = channelId ? ctx.channels.get(channelId) : undefined;

    let scopeLabel: string;
    let scopeTeam: string | null = null;
    let taskLabel: string | null = null;
    if (row.scopeType === 'team' && row.scopeId) {
      const t = ctx.teams.get(row.scopeId);
      scopeLabel = t ? t.name : `已删除的范围${DELETED_MARK}`;
      scopeTeam = t ? t.name : null;
    } else if (row.scopeType === 'channel' && row.scopeId) {
      const c = ctx.channels.get(row.scopeId);
      if (c) {
        scopeLabel = `${c.team?.name ?? c.type} · ${this.channelLabel(c.type)}`;
        scopeTeam = c.team?.name ?? null;
      } else {
        scopeLabel = `已删除的范围${DELETED_MARK}`;
      }
    } else if (row.scopeType === 'task' && row.scopeId) {
      const t = ctx.tasks.get(row.scopeId);
      if (t) {
        scopeLabel = t.title;
        scopeTeam = t.team?.name ?? null;
        taskLabel = t.title;
      } else {
        scopeLabel = `已删除的范围${DELETED_MARK}`;
      }
    } else if (task) {
      scopeLabel = task.title;
      scopeTeam = task.team?.name ?? payloadTeam?.name ?? null;
      taskLabel = task.title;
    } else if (taskId) {
      scopeLabel = `已删除的任务${DELETED_MARK}`;
      scopeTeam = payloadTeam?.name ?? null;
    } else if (channel) {
      scopeLabel = `${channel.team?.name ?? channel.type} · ${this.channelLabel(channel.type)}`;
      scopeTeam = channel.team?.name ?? null;
    } else if (channelId) {
      scopeLabel = `已删除的群聊${DELETED_MARK}`;
      scopeTeam = payloadTeam?.name ?? null;
    } else if (payloadTeam) {
      scopeLabel = payloadTeam.name;
      scopeTeam = payloadTeam.name;
    } else if (scope?.startsWith('team:')) {
      const id = scope.slice(5);
      const t = ctx.teams.get(id);
      scopeLabel = t ? t.name : `已删除的团队${DELETED_MARK}`;
      scopeTeam = t?.name ?? null;
    } else if (scope?.startsWith('task:')) {
      const id = scope.slice(5);
      const t = ctx.tasks.get(id);
      scopeLabel = t ? t.title : `已删除的任务${DELETED_MARK}`;
      scopeTeam = t?.team?.name ?? null;
      taskLabel = t?.title ?? null;
    } else if (teamId) {
      scopeLabel = `已删除的团队${DELETED_MARK}`;
    } else {
      scopeLabel = '全局';
    }
    if (!taskLabel && task) taskLabel = task.title;

    const ownerId =
      row.ownerInstanceId ??
      this.str(p['toInstanceId']) ??
      this.str(p['teamMemberId']) ??
      this.str(p['fromInstanceId']);
    let ownerLabel = '—';
    if (ownerId) {
      const m = ctx.members.get(ownerId);
      ownerLabel = m
        ? this.memberName(m, ownerId)
        : `未识别的成员${DELETED_MARK}`;
    }

    // hook 血缘：创建者 / 接收者 / 投递群 / 周期规则全部从 hook 行解析，
    // 页面不再暴露任何 tmm_/c_/hks_ raw id（raw id 仅在详情「技术信息」折叠区）。
    const hook = this.str(p['hookId'])
      ? ctx.hooks.get(this.str(p['hookId']) as string)
      : undefined;
    const hookTarget = this.hookTargetOf(hook);
    const recipientId = hookTarget.targetInstanceId;
    const recipient = recipientId ? ctx.members.get(recipientId) : undefined;
    const wakeChannel = hookTarget.channelId
      ? ctx.channels.get(hookTarget.channelId)
      : undefined;
    const creator = hook?.ownerInstanceId
      ? ctx.members.get(hook.ownerInstanceId)
      : undefined;
    const mechanism = this.mechanismOf(row, hook);
    const isHookRow = row.kind === TRIGGER_KIND.HOOK_FIRE;

    return {
      scopeLabel,
      scopeTeam,
      ownerLabel,
      taskLabel,
      description: this.buildDescription(row, p, ctx, task ?? null),
      descriptionFull: this.fullDescriptionOf(row, p, ctx),
      mechanism: mechanism.key,
      mechanismLabel: mechanism.label,
      scheduleText: this.scheduleTextOf(row, hook),
      creatorLabel: creator
        ? this.memberName(creator, hook?.ownerInstanceId ?? '')
        : isHookRow
          ? '未识别的创建者'
          : '系统',
      recipientLabel: isHookRow
        ? recipient
          ? this.memberName(recipient, recipientId ?? '')
          : '未指定成员'
        : ownerLabel === '—' || ownerLabel.startsWith('未识别')
          ? '系统内部'
          : ownerLabel,
      recipientChannel: wakeChannel
        ? `${wakeChannel.team?.name ?? wakeChannel.type} · ${this.channelLabel(wakeChannel.type)}`
        : null,
      repeatText: hook?.repeatIntervalMs ? this.repeatTextOf(hook) : null,
    };
  }

  /** 成员展示名：别名（或 agent 名）+ 角色键，永不返回 raw id 作为主名。 */
  private memberName(m: MemberView, rawId: string): string {
    const alias = m.alias ?? m.agent?.name ?? rawId;
    const role = roleKeyOf(m) ?? m.agent?.name;
    return role && alias !== role ? `${alias}（${role}）` : alias;
  }

  /** hook.target JSON 投影（存量行无 wakeSessionId 等键，容忍额外键）。 */
  private hookTargetOf(hook?: HookView): {
    channelId?: string;
    targetInstanceId?: string;
    teamId?: string;
    taskId?: string;
  } {
    const t = hook?.target as
      | {
          channelId?: unknown;
          targetInstanceId?: unknown;
          teamId?: unknown;
          taskId?: unknown;
        }
      | null
      | undefined;
    if (!t || typeof t !== 'object') return {};
    return {
      channelId: this.str(t.channelId) ?? undefined,
      targetInstanceId: this.str(t.targetInstanceId) ?? undefined,
      teamId: this.str(t.teamId) ?? undefined,
      taskId: this.str(t.taskId) ?? undefined,
    };
  }

  /** 触发机制分类（前端 Tab 与详情分组共用）。 */
  private mechanismOf(
    row: Trigger,
    hook?: HookView,
  ): {
    key: TriggerDisplay['mechanism'];
    label: string;
  } {
    if (row.kind === TRIGGER_KIND.HOOK_FIRE) {
      return hook?.repeatIntervalMs
        ? { key: 'repeat', label: '周期定时' }
        : { key: 'once', label: '一次性定时' };
    }
    if (
      row.kind === TRIGGER_KIND.HOOK_POLL ||
      row.kind === TRIGGER_KIND.SESSION_IDLE_SCAN
    ) {
      return { key: 'condition', label: '条件触发' };
    }
    return { key: 'system', label: '系统自动' };
  }

  /** 何时触发（人话 + 北京时间标注，避免 raw ISO 看不懂）。 */
  private scheduleTextOf(row: Trigger, hook?: HookView): string {
    if (row.kind === TRIGGER_KIND.HOOK_POLL) {
      return '团队静默后自动评估（每 30 秒扫描一次）';
    }
    if (row.kind === TRIGGER_KIND.SESSION_IDLE_SCAN) {
      return '会话空闲 / 静默时';
    }
    if (row.kind === TRIGGER_KIND.RECEIPT_NUDGE) {
      return '回执超时后';
    }
    if (row.kind === TRIGGER_KIND.REVIEW_ROUND_TIMEOUT) {
      return '评审轮次超时后';
    }
    if (row.kind === TRIGGER_KIND.PROGRESSION_PATROL) {
      return row.intervalMs
        ? `每 ${this.intervalText(row.intervalMs)} 自动巡检`
        : '任务进展巡检';
    }
    if (row.kind === TRIGGER_KIND.MEMORY_MAINTENANCE) {
      return row.intervalMs
        ? `每 ${this.intervalText(row.intervalMs)} 自动整理`
        : '每天自动整理';
    }
    const interval = hook?.repeatIntervalMs ?? null;
    const clock = this.formatBeijing(hook?.dueAt ?? row.dueAt);
    if (interval === null) return `一次性 · ${clock}`;
    if (interval % 86_400_000 === 0) {
      const days = interval / 86_400_000;
      if (days === 1) return `每天 ${clock}`;
      if (days === 7) {
        const weekday = hook?.dueAt
          ? new Intl.DateTimeFormat('zh-CN', {
              timeZone: 'Asia/Shanghai',
              weekday: 'short',
            }).format(new Date(hook.dueAt))
          : '';
        return `每周${weekday} ${clock}`;
      }
      return `每 ${days} 天 ${clock}`;
    }
    if (interval % 3_600_000 === 0) {
      return `每 ${interval / 3_600_000} 小时（首次 ${clock}）`;
    }
    return `每 ${Math.round(interval / 60_000)} 分钟（首次 ${clock}）`;
  }

  /** 重复次数说明。 */
  private repeatTextOf(hook: HookView): string | null {
    if (!hook.repeatIntervalMs) return null;
    const count =
      hook.repeatMaxFires != null
        ? `最多 ${hook.repeatMaxFires} 次`
        : '长期重复（至有效期结束）';
    return `${count} · 已触发 ${hook.fireCount ?? 0} 次`;
  }

  /** ISO 时刻 → 「12月02日 09:00（北京时间）」。 */
  private formatBeijing(d: Date | string | null): string {
    if (!d) return '时间待定';
    const date = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(date.getTime())) return '时间待定';
    return `${date.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })}（北京时间）`;
  }

  /** 毫秒周期 → 「30 分钟 / 2 小时 / 1 天」。 */
  private intervalText(ms: number): string {
    if (ms % 86_400_000 === 0) return `${ms / 86_400_000} 天`;
    if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
    return `${Math.round(ms / 60_000)} 分钟`;
  }

  private channelLabel(type: string): string {
    if (type === 'team_group') return '群聊';
    if (type === 'private') return '私聊';
    return type;
  }

  private buildDescription(
    row: Trigger,
    p: Record<string, unknown>,
    ctx: DisplayCtx,
    task: { id: string; title: string } | null,
  ): string {
    const fallback = this.kindLabel(row.kind);
    if (
      row.kind === TRIGGER_KIND.HOOK_FIRE ||
      row.kind === TRIGGER_KIND.HOOK_POLL
    ) {
      const hookId = this.str(p['hookId']);
      const hook = hookId ? ctx.hooks.get(hookId) : undefined;
      if (hook) return this.collapse(hook.wakeText, 120) || fallback;
      if (hookId) return `${fallback} · 唤醒词不可用（原记录已删除）`;
      const purpose = this.str(p['purpose']);
      return purpose ? this.collapse(purpose, 120) : fallback;
    }
    if (row.kind === TRIGGER_KIND.RECEIPT_NUDGE) {
      const receiptId = this.str(p['receiptId']);
      const receipt = receiptId ? ctx.receipts.get(receiptId) : undefined;
      if (receipt) return this.collapse(receipt.summary, 100) || fallback;
      if (receiptId) return `${fallback} · 关联回执已删除`;
      return fallback;
    }
    if (row.kind === TRIGGER_KIND.REVIEW_ROUND_TIMEOUT) {
      const issueId = this.str(p['issueId']);
      const round = p['round'];
      const roundText =
        typeof round === 'number' || typeof round === 'string'
          ? ` 第${round}轮`
          : '';
      if (issueId) {
        const issue = ctx.issues.get(issueId);
        return `评审轮次超时 · issue《${issue?.title ?? `已删除的议题${DELETED_MARK}`}》${roundText}`.trim();
      }
      return fallback;
    }
    if (row.kind === TRIGGER_KIND.PROGRESSION_PATROL) {
      if (task) return `任务《${task.title}》巡检`;
      const tid = this.str(p['taskId']);
      if (tid) return `已删除的任务巡检${DELETED_MARK}`;
      return fallback;
    }
    if (row.kind === TRIGGER_KIND.SESSION_IDLE_SCAN) {
      const sessionId = this.str(p['sessionId']);
      const suffix =
        p['reason'] === 'silent-session' ? '事件静默看门狗' : '空闲扫描';
      if (sessionId) {
        // 会话 → 成员展示（owner join 同镜像：alias，回退 agent 名）；raw id 留括号可追查。
        // 会话/成员缺失 → 人话降级 `已删除的会话的<suffix>`，列表永不 500。
        const session = ctx.sessions.get(sessionId);
        const memberId = session?.teamMemberId ?? null;
        const member = memberId ? ctx.members.get(memberId) : undefined;
        if (member) {
          const label = member.alias ?? member.agent?.name ?? memberId;
          return `${label} 的会话${suffix}`;
        }
        return `已删除的会话的${suffix}`;
      }
      const scope = this.str(p['scope']);
      return scope ? `空闲扫描 · ${scope}` : fallback;
    }
    if (row.kind === TRIGGER_KIND.MEMORY_MAINTENANCE) {
      const purpose = this.str(p['purpose']);
      return purpose
        ? `${fallback} · ${this.collapse(purpose, 120)}`
        : fallback;
    }
    return fallback;
  }

  private normalizePageSize(pageSize?: number): number {
    return normalizePageSize(pageSize);
  }
}
