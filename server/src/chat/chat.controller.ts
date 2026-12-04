import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { UseGuards } from '@nestjs/common';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { ChatService } from './chat.service';
import { MessageReceiptsService } from './message-receipts.service';
import { CreateDmChannelDto } from './dto/create-dm-channel.dto';
import { CreateMessageDto } from './dto/create-message.dto';
import { QueryMessagesDto } from './dto/query-messages.dto';
import { UpdateChannelDto } from './dto/update-channel.dto';
import {
  CleanupMessagesDto,
  DeleteMessagesDto,
} from './dto/delete-messages.dto';

/**
 * 群聊端点（09 篇 §3.5 Chat，全局前缀 /api/v1）。
 *
 * 权限在 ChatService 层校验（channel → taskId → teamId → teamUserMember）：
 * 路由参数是 :id（频道 id），团队归属需经频道反查任务/团队，
 * 路径守卫无法直接取团队，故不适用本模块。
 * 调用者身份经全局 JwtAuthGuard 挂载的 req.user（@CurrentUser()）获取。
 * 叠加 PermissionGuard（CONF-02 方案②补齐矩阵守卫）：读端点 chats.view，
 * 写端点按语义 chats.create / chats.edit / chats.delete；标记已读（PATCH /read）
 * 属个人阅读状态（channel 级 lastReadAt），归 chats.view 读操作延伸，
 * 避免 member 只读用户被误拒（UX-09 功能保留）。
 */
@ApiTags('chat')
@ApiBearerAuth()
@Controller()
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly receipts: MessageReceiptsService,
  ) {}

  @Get('channels')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary: '可访问频道列表（team_group + private，type 过滤，支持 teamId）',
  })
  @ApiQuery({
    name: 'type',
    required: false,
    description: '频道类型过滤：team_group | private',
  })
  @ApiQuery({
    name: 'teamId',
    required: false,
    description: '团队 id 过滤（每团队一群）',
  })
  @ApiQuery({
    name: 'taskId',
    required: false,
    description: '过渡期 taskId，经 Task.teamId 映射到 team',
  })
  findChannels(
    @CurrentUser() user: AuthenticatedUser,
    @Query('type') type?: string,
    @Query('teamId') teamId?: string,
    @Query('taskId') taskId?: string,
  ) {
    return this.chatService.findAccessibleChannels(
      user.id,
      type,
      teamId,
      taskId,
    );
  }

  /**
   * 频道信息（类型/关联任务/成员 Agent）。
   * GET /api/v1/channels/:id
   */
  @Get('channels/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({ summary: '频道详情（类型/关联任务/成员 Agent）' })
  findOne(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.chatService.findOne(id, user.id);
  }

  /**
   * 历史消息游标分页。
   * GET /api/v1/channels/:id/messages?cursor=&limit= → {items, nextCursor}
   */
  @Get('channels/:id/messages')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary:
      '历史消息游标分页（首页取最新 limit 条；游标=上页最早 id，下一页取更老；items id 升序）',
  })
  findMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() query: QueryMessagesDto,
  ) {
    return this.chatService.findMessages(id, user.id, query);
  }

  /**
   * P4：成员跨群私聊消息聚合读（不移动历史消息）。
   * GET /api/v1/members/:id/messages?cursor=&limit=
   */
  @Get('members/:id/messages')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({ summary: '成员私聊消息聚合（按 memberId 跨群，id 升序）' })
  findMemberMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() query: QueryMessagesDto,
  ) {
    return this.chatService.findMemberMessages(id, user.id, query);
  }

  /**
   * P4：成员私聊一次全部已读（该成员所有 private 频道）。
   * PATCH /api/v1/members/:id/read
   */
  @Patch('members/:id/read')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({ summary: '成员私聊已读（跨群全部 private 频道）' })
  markMemberRead(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.chatService.markMemberRead(id, user.id);
  }

  /**
   * 待回执查询（plan-review-execution-gates Todo 5 缺失的独立端点）。
   * GET /api/v1/messages/receipts?taskId=&teamId=&status= → {items, pending, total}
   * - items：回执行（id/messageId/from/to/status/createdAt），按查询参数过滤，
   *   status 缺省 = 全量；
   * - pending/total：作用域内 n/N 计数（MessageReceiptsService.countPending 同口径）。
   */
  @Get('messages/receipts')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary:
      '待回执查询（taskId/teamId/status 过滤 → {items, pending, total}）',
  })
  @ApiQuery({
    name: 'taskId',
    required: false,
    description: '归属任务过滤',
  })
  @ApiQuery({
    name: 'teamId',
    required: false,
    description: '归属团队过滤',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    description: '回执状态过滤：pending | acked | expired（缺省全量）',
  })
  findReceipts(
    @CurrentUser() user: AuthenticatedUser,
    @Query('taskId') taskId?: string,
    @Query('teamId') teamId?: string,
    @Query('status') status?: string,
  ) {
    void user;
    return this.receipts.listReceipts({ taskId, teamId, status });
  }

  /**
   * 会话历史（完整历史直接读 opencode serve 会话，含 agent 思考/工具调用）。
   * GET /api/v1/channels/:id/session-history → {items, nextCursor, source: 'session'|'db'}
   * - private 频道且会话已绑定 worker → serve 全量会话消息转换（source='session'，无游标）；
   * - **群聊频道 + `?teamMemberId=tmm_…`** → 同上，但按该席位的会话取（用于「点成员看其
   *   完整过程」，替代此前只能对群聊消息做客户端筛选、拿不到 reasoning/tool 的做法）；
   *   群聊缺 teamMemberId → 400（不放松越权读整团会话）；
   * - 未绑定/worker 不可用 → 回退平台消息表（source='db'）。
   */
  @Get('channels/:id/session-history')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary: '私聊会话历史（serve 完整会话，含思考/工具；回退平台表）',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: '每页条数（默认 50，上限 100）',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description:
      '游标 = 上页最早一条平台消息 id；缺省查第一页（最新 limit 条）',
  })
  getSessionHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() query: QueryMessagesDto,
  ) {
    return this.chatService.getSessionHistory(id, user.id, query);
  }

  /**
   * @ 触发结果轮询（前端 SSE 兜底）。
   * GET /api/v1/channels/:id/trigger-results/:messageId → {triggers:[{agentId,status,replyMessageId?}]}
   */
  @Get('channels/:id/trigger-results/:messageId')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({
    summary: '@ 触发结果轮询（被触发 Agent、dispatch 状态、回复消息 id）',
  })
  getTriggerResults(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    return this.chatService.getTriggerResults(id, user.id, messageId);
  }

  /**
   * 发消息（8 步流程：权限→@解析→落库→广播→分派→上下文→Loading→收敛）。
   * POST /api/v1/channels/:id/messages → 201 + {message, triggers[]}
   */
  @Post('channels/:id/messages')
  @HttpCode(201)
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.create')
  @ApiOperation({
    summary: '发消息 + @ 触发（8 步流程，返回 {message, triggers}）',
  })
  createMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CreateMessageDto,
  ) {
    return this.chatService.createMessage(id, user.id, dto);
  }

  /**
   * 中止频道中正在运行的 agent 回合（P5 用户主动停止）。
   *
   * POST /api/v1/channels/:id/abort → 200 + { aborted, sessions }
   *
   * 与"重置会话"（reset-session）的区别：本端点**只停当前这一轮**，
   * 会话与历史保留，下一条消息继续同一会话（对齐 GUI 停止按钮语义）。
   * 幂等：无运行中会话时返回 { aborted: false }（用户可连点）。
   */
  @Post('channels/:id/abort')
  @HttpCode(200)
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.create')
  @ApiOperation({
    summary: '中止频道中正在运行的 agent 回合（只停本轮，不丢会话）',
  })
  abortChannel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: { teamMemberId?: string; agentId?: string },
  ) {
    return this.chatService.abortRunningSession(id, user.id, {
      ...(dto?.teamMemberId === undefined
        ? {}
        : { teamMemberId: dto.teamMemberId }),
      ...(dto?.agentId === undefined ? {} : { agentId: dto.agentId }),
    });
  }

  /**
   * 创建 private 私聊频道（FR-14，与群聊共用该 Agent 会话）。
   * POST /api/v1/dm-channels → 201 + 频道对象（重复创建幂等返回已有）
   */
  @Post('dm-channels')
  @HttpCode(201)
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.create')
  @ApiOperation({
    summary: '创建私聊频道（type=private，重复创建幂等返回已有）',
  })
  createDmChannel(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDmChannelDto,
  ) {
    return this.chatService.createDmChannel(user.id, dto);
  }

  /**
   * 删除会话（UX-09 soft delete：deletedAt 置当前时间，列表隐藏 + 不可访问）。
   * DELETE /api/v1/channels/:id → {id, deletedAt}
   */
  @Delete('channels/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.delete')
  @ApiOperation({ summary: '删除会话（soft delete，频道从列表隐藏）' })
  removeChannel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.chatService.removeChannel(id, user.id);
  }

  /**
   * 群聊历史整理：勾选消息物理删除（仅 chats.delete 权限）。
   * DELETE /api/v1/messages {ids} → {deleted}
   */
  @Delete('messages')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.delete')
  @ApiOperation({ summary: '批量物理删除消息（管理员整理群聊历史）' })
  deleteMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DeleteMessagesDto,
  ) {
    return this.chatService.deleteMessages(dto.ids, user.id);
  }

  /**
   * 群聊历史整理：按时间范围清理频道消息（仅 chats.delete 权限）。
   * DELETE /api/v1/channels/:id/messages?from=&to= → {deleted}
   */
  @Delete('channels/:id/messages')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.delete')
  @ApiOperation({ summary: '按时间范围物理清理频道消息（管理员）' })
  cleanupMessages(@Param('id') id: string, @Query() dto: CleanupMessagesDto) {
    return this.chatService.cleanupChannelMessages(
      id,
      new Date(dto.from),
      new Date(dto.to),
    );
  }

  /**
   * 群聊历史整理：清空整个团队群历史（消息 + 该团队各席位在 vteam 的会话）。
   * DELETE /api/v1/channels/:id/messages/all → {messages, sessions}
   */
  @Delete('channels/:id/messages/all')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.delete')
  @ApiOperation({ summary: '清空团队群历史：消息 + 各 Agent 在 vteam 的会话' })
  clearChannelHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.chatService.clearChannelHistory(id, user.id);
  }

  /**
   * 置顶/取消置顶（UX-09）。
   * PATCH /api/v1/channels/:id {pinned: boolean} → 更新后频道 DTO
   */
  @Patch('channels/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.edit')
  @ApiOperation({ summary: '置顶/取消置顶（{pinned: boolean}）' })
  updateChannel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateChannelDto,
  ) {
    return this.chatService.updateChannelPinned(id, user.id, dto.pinned);
  }

  /**
   * 标记已读（UX-09，channel 级 lastReadAt=now 简化）。
   * PATCH /api/v1/channels/:id/read → {id, lastReadAt}
   */
  @Patch('channels/:id/read')
  @UseGuards(PermissionGuard)
  @RequirePermission('chats.view')
  @ApiOperation({ summary: '标记已读（lastReadAt=now，channel 级）' })
  markChannelRead(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.chatService.markChannelRead(id, user.id);
  }
}
