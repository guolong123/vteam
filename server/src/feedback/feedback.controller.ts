import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AdminGuard } from '../users/admin.guard';
import { FeedbackService } from './feedback.service';
import { QueryFeedbackDto, UpdateFeedbackDto } from './dto/feedback.dto';

/**
 * 平台反馈管理端点（platform-feedback；**全部 AdminGuard**——平台级治理功能，
 * 普通成员不可见）。
 * - GET /api/v1/feedback：status/category/severity 过滤 + target/query 模糊 + 分页
 * - GET /api/v1/feedback/:id：详情（含已软删行）
 * - PATCH /api/v1/feedback/:id：审核流转（status/reviewNote/duplicateOf）
 * - DELETE /api/v1/feedback/:id：软删（清理刷屏/无效反馈）
 *
 * 写入主通道是 Agent 侧 MCP 工具（vteam_feedback_report / vteam_feedback_list，
 * 白名单恒放行）；本控制器只承载**人工审核面**，不开放人工上报（REST create）。
 */
@ApiTags('feedback')
@ApiBearerAuth()
@Controller('feedback')
@UseGuards(AdminGuard)
export class FeedbackController {
  constructor(private readonly feedbackService: FeedbackService) {}

  /**
   * 反馈列表（status/category/severity 过滤 + target/query 模糊 + 分页）。
   * GET /api/v1/feedback?status=new&category=platform_tool&page=1
   *   → 200 {items, total, page, pageSize}。
   */
  @Get()
  @ApiOperation({
    summary:
      '平台反馈列表（管理员；status/category/severity 过滤 + 模糊搜索 + 分页）',
  })
  findAll(@Query() query: QueryFeedbackDto) {
    return this.feedbackService.findAll(query);
  }

  /**
   * 导出反馈 CSV（管理员；同列表筛选，不分页；UTF-8 BOM 可直接用 Excel 打开）。
   * 注意：必须声明在 `:id` 之前，否则会被 `GET /feedback/:id` 吞掉。
   */
  @Get('export')
  @ApiOperation({
    summary: '导出平台反馈 CSV（管理员；与列表相同的筛选条件，不分页）',
  })
  async exportCsv(
    @Query() query: QueryFeedbackDto,
    @Res() res: Response,
  ): Promise<void> {
    const csv = await this.feedbackService.exportCsv(query);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="feedback-export-${stamp}.csv"`,
    );
    res.send(csv);
  }

  /**
   * 反馈详情（含已软删行——管理页需要看到软删历史）。
   * GET /api/v1/feedback/:id → 200 反馈行；不存在 → 404 FEEDBACK_NOT_FOUND。
   */
  @Get(':id')
  @ApiOperation({ summary: '平台反馈详情（含已软删行）' })
  findOne(@Param('id') id: string) {
    return this.feedbackService.findOne(id);
  }

  /**
   * 审核流转（status/reviewNote/duplicateOf 部分更新，至少传一个）。
   * PATCH /api/v1/feedback/:id → 200 更新后的反馈行；
   * 非法状态流转 → 409 FEEDBACK_TRANSITION_INVALID；
   * duplicate 缺 duplicateOf / 指向无效 → 400 FEEDBACK_DUPLICATE_REF_INVALID。
   */
  @Patch(':id')
  @ApiOperation({
    summary: '平台反馈审核流转（管理员；状态机校验 + 审核备注）',
  })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateFeedbackDto,
    @Req() req: Request,
  ) {
    const viewer = req.user as { id?: string } | undefined;
    return this.feedbackService.update(id, dto, viewer?.id);
  }

  /**
   * 软删反馈（deletedAt=now，列表默认不可见；对齐 memories 归档语义）。
   * DELETE /api/v1/feedback/:id → 200 软删后的行；不存在/已软删 → 404。
   */
  @Delete(':id')
  @ApiOperation({ summary: '软删平台反馈（管理员；列表默认不可见）' })
  remove(@Param('id') id: string) {
    return this.feedbackService.softDelete(id);
  }
}
