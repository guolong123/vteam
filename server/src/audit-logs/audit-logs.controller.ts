import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminGuard } from '../users/admin.guard';
import { AuditLogsService } from './audit-logs.service';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';

/**
 * 审计日志查询端点（系统管理；全部 AdminGuard）。
 * 只读：写入由内部 AuditLogsService / worker audit.log 事件完成，不开放人工伪造写入。
 */
@ApiTags('audit-logs')
@ApiBearerAuth()
@Controller('audit-logs')
@UseGuards(AdminGuard)
export class AuditLogsController {
  constructor(private readonly auditLogsService: AuditLogsService) {}

  @Get()
  @ApiOperation({
    summary:
      '审计日志列表（管理员；分类/级别/操作者/对象/关键字/时间范围过滤 + 分页）',
  })
  findAll(@Query() query: QueryAuditLogDto) {
    return this.auditLogsService.findAll(query);
  }

  @Get(':id')
  @ApiOperation({ summary: '审计日志详情（管理员）' })
  findOne(@Param('id') id: string) {
    return this.auditLogsService.findOne(id);
  }
}
