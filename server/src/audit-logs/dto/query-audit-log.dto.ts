import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginatedQueryDto } from '../../common/dto/paginated-query.dto';

/**
 * GET /audit-logs 查询参数（系统管理审计日志页）。
 * - category / severity / actorType / action：精确筛选；
 * - actorId / target：包含匹配；
 * - query：summary / action / target / actorId 全文模糊；
 * - from / to：createdAt 时间范围（ISO 8601，含边界）。
 */
export class QueryAuditLogDto extends PaginatedQueryDto {
  @ApiPropertyOptional({
    description: '大类（worker_error/session_watchdog/user_operation/...）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  category?: string;

  @ApiPropertyOptional({ description: '级别（info/warning/error/critical）' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  severity?: string;

  @ApiPropertyOptional({
    description: '操作者类型（user/agent/worker/system）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(24)
  actorType?: string;

  @ApiPropertyOptional({
    description: '动作编码（精确匹配，如 worker.model.serve_error）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  action?: string;

  @ApiPropertyOptional({ description: '操作者 id（包含匹配）' })
  @IsOptional()
  @IsString()
  @MaxLength(191)
  actorId?: string;

  @ApiPropertyOptional({
    description: '操作对象（包含匹配，如 session:s_xxx）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  target?: string;

  @ApiPropertyOptional({
    description: '关键字（action/summary/target/actorId 模糊匹配）',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  query?: string;

  @ApiPropertyOptional({ description: '起始时间（ISO 8601，含边界）' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ description: '结束时间（ISO 8601，含边界）' })
  @IsOptional()
  @IsDateString()
  to?: string;
}
