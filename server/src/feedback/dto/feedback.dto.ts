import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginatedQueryDto } from '../../common/dto/paginated-query.dto';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_SEVERITIES,
  FEEDBACK_STATUSES,
} from '../feedback.constants';

/**
 * GET /feedback 查询参数（status/category/severity 过滤 + target/title 模糊 +
 * taskId 溯源过滤 + 分页，对齐 QueryMemoriesDto 模式，返回 {items, total, page, pageSize}）。
 *
 * 软删三态（复用 deletedAt 列，对齐 memories archived 语义）：
 * `undefined`/`false`=只看活跃，`true`=只看已软删。
 */
export class QueryFeedbackDto extends PaginatedQueryDto {
  @ApiPropertyOptional({
    description: '状态过滤（new/triaged/accepted/rejected/duplicate/fixed）',
    enum: Object.values(FEEDBACK_STATUSES),
  })
  @IsOptional()
  @IsIn(Object.values(FEEDBACK_STATUSES))
  status?: string;

  @ApiPropertyOptional({
    description:
      '类别过滤（platform_mechanism/platform_tool/external_tool/model/other）',
    enum: Object.values(FEEDBACK_CATEGORIES),
  })
  @IsOptional()
  @IsIn(Object.values(FEEDBACK_CATEGORIES))
  category?: string;

  @ApiPropertyOptional({
    description: '严重度过滤（blocker/major/minor/suggestion）',
    enum: Object.values(FEEDBACK_SEVERITIES),
  })
  @IsOptional()
  @IsIn(Object.values(FEEDBACK_SEVERITIES))
  severity?: string;

  @ApiPropertyOptional({
    description: '对象模糊匹配（target 列 contains）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(191)
  target?: string;

  @ApiPropertyOptional({
    description: '标题/正文模糊搜索（title/content contains）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  query?: string;

  @ApiPropertyOptional({ description: '按来源任务过滤（taskId 精确匹配）' })
  @IsOptional()
  @IsString()
  taskId?: string;

  @ApiPropertyOptional({
    description: '软删过滤：true=只看已软删，false/缺省=只看活跃',
  })
  @IsOptional()
  deleted?: boolean;
}

/**
 * PATCH /feedback/:id 请求体（status/reviewNote/duplicateOf 部分更新，
 * 至少传一个；状态流转合法性由 service 按 FEEDBACK_TRANSITIONS 校验）。
 */
export class UpdateFeedbackDto {
  @ApiPropertyOptional({
    description: '目标状态（须按状态机从当前状态流转）',
    enum: Object.values(FEEDBACK_STATUSES),
  })
  @IsOptional()
  @IsIn(Object.values(FEEDBACK_STATUSES))
  status?: string;

  @ApiPropertyOptional({
    description: '审核备注（拒绝理由/处理说明）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  reviewNote?: string;

  @ApiPropertyOptional({
    description: 'status=duplicate 时指向的原始反馈 id（fb_）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(191)
  duplicateOf?: string;
}
