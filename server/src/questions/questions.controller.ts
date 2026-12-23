import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { TASK_ERRORS } from '../common/constants/task.constants';
import { TEAM_MEMBERSHIP_ERRORS } from '../common/guards/team-membership.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { AUTH_ERRORS } from '../auth/auth.constants';
import { QUESTIONS_ERRORS } from './questions.constants';
import { ReplyQuestionDto } from './dto/reply-question.dto';
import { QuestionsService } from './questions.service';
import { assertTeamMember } from '../common/team-access';

/**
 * 模型提问 / 工具权限确认端点（会话页弹窗 + 补拉数据源）。
 * - GET /questions?taskId=&status=pending：成员只读（chats.view，对齐群聊域权限矩阵），刷新/进入页面补拉弹窗；
 * - POST /questions/:id/reply：成员回复（chats.edit，member 矩阵已预置），question=answers / permission=response。
 * 全局 JwtAuthGuard（APP_GUARD）已鉴权，方法级挂 PermissionGuard + RequirePermission。
 * 任务归属校验与群聊同链：question/task → taskId → teamId → teamUserMember，
 * 非团队成员读/回任务提问 403 PERMISSION_TEAM_NOT_MEMBER。
 * M0 止血：GET /questions 必须有 taskId 或 teamId 过滤条件（双空 → 400
 * QUESTION_FILTER_REQUIRED），不再全量返回；过滤后仍按成员资格校验（fail-closed）。
 * 全局前缀 /api/v1（main.ts 已设置），实际路由 /api/v1/questions。
 */
@ApiTags('questions')
@ApiBearerAuth()
@Controller('questions')
export class QuestionsController {
  constructor(
    private readonly questionsService: QuestionsService,
    private readonly prisma: PrismaService,
  ) {}

  /** GET /api/v1/questions?taskId=&teamId=&status=pending → 200 + Array<AgentQuestionDto>（会话页补拉）。 */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary:
      'Agent 提问/权限确认列表（按 taskId/teamId/status 过滤，会话页补拉）',
  })
  async findAll(
    @Query('taskId') taskId?: string,
    @Query('teamId') teamId?: string,
    @Query('status') status?: string,
    @CurrentUser() user?: { id: string },
  ) {
    // M0：缺过滤条件不得全量返回（原实现双空直接 findAll 全表）
    if (!taskId && !teamId) {
      throw new BadRequestException({
        code: QUESTIONS_ERRORS.QUESTION_FILTER_REQUIRED,
        message: '必须指定 taskId 或 teamId 过滤条件',
      });
    }
    // 有过滤条件时归属校验必然依赖调用方身份，缺失即 fail-closed
    if (!user?.id) {
      throw new UnauthorizedException({
        code: AUTH_ERRORS.UNAUTHORIZED,
        message: '未认证或 token 无效/已过期',
      });
    }
    if (taskId) {
      await this.assertTaskMember(taskId, user.id);
    }
    if (teamId) {
      await this.assertTeamMember(teamId, user.id);
    }
    return this.questionsService.findAll({ taskId, teamId, status });
  }

  /**
   * POST /api/v1/questions/:id/reply → 200 + 更新后 DTO。
   * question：{answers: string[][] | null}（null=拒绝）；permission：{response: once|always|reject}。
   */
  @Post(':id/reply')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.edit')
  @ApiOperation({
    summary:
      '回复 Agent 提问/权限确认（question=answers / permission=response）',
  })
  async reply(
    @Param('id') id: string,
    @Body() dto: ReplyQuestionDto,
    @CurrentUser() user: { id: string },
  ) {
    if (user?.id) {
      const row = await (this.prisma as any).agentQuestion.findUnique({
        where: { id },
        select: { taskId: true, sessionId: true },
      });
      if (row?.taskId) {
        await this.assertTaskMember(row.taskId, user.id);
      } else if (row?.sessionId) {
        // 团队会话行（taskId 空）：回退按会话所属团队校验成员资格——否则只剩通用
        // guard，团队问题回复等于无归属鉴权。ses_ 存量行反查不到会话 → 维持原行为。
        const sess = await (this.prisma as any).session.findUnique({
          where: { id: row.sessionId },
          select: { teamId: true },
        });
        if (sess?.teamId) {
          await this.assertTeamMember(sess.teamId, user.id);
        }
      }
    }
    return this.questionsService.reply(id, dto, user?.id);
  }

  /** 任务归属团队成员校验：taskId → teamId → teamUserMember，否则 403。 */
  private async assertTaskMember(
    taskId: string,
    userId: string,
  ): Promise<void> {
    // 团队级平台确认（createForPlatform teamId）：taskId 列落 `team:<teamId>`，
    // 无对应任务行 —— 直接按团队成员校验，不能按任务查表（否则永远 TASK_NOT_FOUND）。
    if (taskId.startsWith('team:')) {
      await this.assertTeamMember(taskId.slice('team:'.length), userId);
      return;
    }
    const task = await (this.prisma as any).task.findUnique({
      where: { id: taskId },
      select: { teamId: true },
    });
    if (!task) {
      throw new NotFoundException({
        code: TASK_ERRORS.TASK_NOT_FOUND,
        message: '任务不存在',
      });
    }
    await this.assertTeamMember(task.teamId, userId);
  }

  /** 团队路径成员校验（GET /questions teamId 过滤用）：调用者是该团队成员（403 否则）。 */
  private async assertTeamMember(
    teamId: string,
    userId: string,
  ): Promise<void> {
    await assertTeamMember(this.prisma, teamId, userId);
  }
}
