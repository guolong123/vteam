import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  NotFoundException,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { CHANNEL_TYPE } from '../common/constants/event.constants';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildHookFireDedupKey,
  HOOK_KIND,
  HOOK_REPEAT_DEFAULT_TTL_MS,
} from '../triggers/hook.constants';
import { HookService } from '../triggers/hook.service';
import { CreateHookDto } from './dto/create-hook.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOOK_MIN_FIRST_DELAY_MS = 60_000;
const HOOK_MAX_TTL_MS = 90 * DAY_MS;
const HOOK_MAX_ONESHOT_TTL_MS = 7 * DAY_MS;

/**
 * 周期/一次性唤醒的 UI 写入口（POST /api/v1/hooks）。
 *
 * MCP `hook_register` 面向 Agent（身份来自执行上下文），本端点面向人：
 * 登录用户在自己所属的团队里为某个席位创建「每天/每周/每 N 小时」定时唤醒。
 * 服务端解析团队、群聊频道、目标席位身份并落 hook + hook_fire（同事务），
 * 与 MCP 创建的 hook 共用同一套执行/展示/取消链路。
 *
 * 鉴权：admin 全局；成员须是团队 team_user_members 成员；目标席位必须属于该团队。
 */
@ApiTags('hooks')
@ApiBearerAuth()
@Controller('hooks')
export class HooksController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hooks: HookService,
  ) {}

  @Post()
  @ApiOperation({
    summary: '创建定时唤醒（一次性或每天/每周/每 N 小时重复）',
  })
  async create(@Body() dto: CreateHookDto, @Req() req: Request) {
    const viewerId = (req.user as { id?: string } | undefined)?.id;
    if (!viewerId) {
      throw new UnauthorizedException({
        code: 'AUTH_UNAUTHORIZED',
        message: '未认证或 token 无效',
      });
    }
    if (!(await this.isAdmin(viewerId))) {
      const rel = await this.prisma.teamUserMember.findUnique({
        where: { teamId_userId: { teamId: dto.teamId, userId: viewerId } },
        select: { id: true },
      });
      if (!rel) {
        throw new ForbiddenException({
          code: 'HOOK_FORBIDDEN',
          message: '仅该团队成员可在本团队创建定时唤醒',
        });
      }
    }

    const team = await this.prisma.team.findUnique({
      where: { id: dto.teamId },
      select: { id: true, name: true },
    });
    if (!team) {
      throw new NotFoundException({
        code: 'HOOK_TEAM_NOT_FOUND',
        message: `团队 ${dto.teamId} 不存在`,
      });
    }
    const member = await this.prisma.teamMember.findFirst({
      where: { id: dto.targetInstanceId, teamId: dto.teamId },
      select: {
        id: true,
        alias: true,
        agent: { select: { name: true } },
      },
    });
    if (!member) {
      throw new ForbiddenException({
        code: 'HOOK_TARGET_FORBIDDEN',
        message: `目标席位 ${dto.targetInstanceId} 不属于团队 ${team.name}`,
      });
    }
    // 同会话唤醒契约：hook 到期后在目标席位「已有的会话」里投递 wake 消息。
    // 席位无会话时创建出来的任务到点只会 expired，白白误导用户 —— 提前拒绝。
    const session = await this.prisma.session.findFirst({
      where: { teamId: dto.teamId, teamMemberId: dto.targetInstanceId },
      select: { id: true },
    });
    if (!session) {
      throw new BadRequestException({
        code: 'HOOK_TARGET_NO_SESSION',
        message: `${member.alias ?? member.agent?.name ?? '该席位'} 暂无绑定会话，请先在团队群里 @ 它一次，再创建定时任务`,
      });
    }
    const channel = await this.prisma.chatChannel.findFirst({
      where: {
        teamId: dto.teamId,
        type: CHANNEL_TYPE.team_group,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!channel) {
      throw new NotFoundException({
        code: 'HOOK_CHANNEL_NOT_FOUND',
        message: `${team.name} 暂无团队群聊，无法投递唤醒消息`,
      });
    }

    const dueAt = new Date(dto.dueAt);
    const now = new Date();
    if (Number.isNaN(dueAt.getTime())) {
      throw new BadRequestException({
        code: 'HOOK_BAD_DUE_AT',
        message: '首次触发时刻格式错误',
      });
    }
    if (dueAt.getTime() < now.getTime() + HOOK_MIN_FIRST_DELAY_MS) {
      throw new BadRequestException({
        code: 'HOOK_DUE_TOO_SOON',
        message: '首次触发至少设置在 1 分钟之后',
      });
    }
    const repeatIntervalMs = dto.repeatIntervalMs ?? null;
    // 周期：最短 30 天，按次数推导但不超 90 天（HookService 侧还会复核上界）；
    // 一次性：到点后 1h 过期，且不超过 7 天。
    const expiresAt =
      repeatIntervalMs !== null
        ? new Date(
            Math.min(
              now.getTime() + HOOK_MAX_TTL_MS,
              now.getTime() +
                Math.max(
                  HOOK_REPEAT_DEFAULT_TTL_MS,
                  repeatIntervalMs * (dto.repeatMaxFires ?? 30),
                ),
            ),
          )
        : new Date(
            Math.min(
              now.getTime() + HOOK_MAX_ONESHOT_TTL_MS,
              dueAt.getTime() + 60 * 60 * 1000,
            ),
          );
    if (dueAt.getTime() >= expiresAt.getTime()) {
      throw new BadRequestException({
        code: 'HOOK_DUE_OUT_OF_RANGE',
        message:
          '首次触发时刻超出允许排期范围（周期最长 90 天，一次性最长 7 天）',
      });
    }

    const repeatMaxFires = dto.repeatMaxFires ?? null;
    const dedupKey = [
      'hook',
      'team',
      dto.teamId,
      dto.targetInstanceId,
      dueAt.toISOString(),
      String(repeatIntervalMs ?? 0),
      String(repeatMaxFires ?? 0),
    ].join(':');
    let created;
    try {
      created = await this.hooks.registerHook({
        scopeType: 'team',
        scopeId: dto.teamId,
        // 目标席位即所有者：被唤醒的 Agent 可用 hook_cancel 自行取消。
        ownerInstanceId: dto.targetInstanceId,
        kind: HOOK_KIND.TIME,
        wakeText: dto.wakeText,
        target: {
          taskId: null,
          teamId: dto.teamId,
          channelId: channel.id,
          targetInstanceId: dto.targetInstanceId,
        },
        dueAt,
        repeatIntervalMs,
        repeatMaxFires,
        expiresAt,
        dedupKey,
      });
    } catch (err) {
      throw new BadRequestException({
        code: 'HOOK_CREATE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    const fire = await this.prisma.trigger.findUnique({
      where: { dedupKey: buildHookFireDedupKey(created.id) },
      select: { id: true },
    });
    return {
      hookId: created.id,
      triggerId: fire?.id ?? null,
      status: created.status,
      kind: created.kind,
      dueAt: created.dueAt,
      expiresAt: created.expiresAt,
      repeatIntervalMs,
      repeatMaxFires,
      teamName: team.name,
      targetName: member.alias ?? member.agent?.name ?? member.id,
      channelId: channel.id,
    };
  }

  /** 与 TriggersService 同口径（permissions.all 或 users.manage）。 */
  private async isAdmin(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { role: true },
    });
    if (!user || !user.enabled) return false;
    const permissions = (user.role.permissions ?? {}) as Record<
      string,
      unknown
    >;
    if (permissions.all === true) return true;
    const usersPerm = permissions.users as { manage?: boolean } | undefined;
    return usersPerm?.manage === true;
  }
}
