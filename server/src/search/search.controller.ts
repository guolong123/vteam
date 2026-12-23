import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { PrismaService } from '../prisma/prisma.service';
import { SEARCH_ERRORS } from './search.constants';
import { backfillSearchIndex } from './search-indexer';
import { SearchService } from './search.service';

/**
 * 统一检索端点（search 域 P0，全部在 vteam 内部）。
 *
 * - `GET /api/v1/search?q=&types=&teamId=&taskId=&tags=&limit=`
 *   全局 JWT 兜底认证；权限范围由 SearchService.searchForUser 按团队成员关系 +
 *   平台管理员判定，不信任调用方传入的 teamId（越权 → 403 SEARCH_TEAM_FORBIDDEN）。
 *   返回 `{query, querySignals, lowConfidence, results[]}`，results 含 ref/snippet/link。
 * - `POST /api/v1/search/reindex`
 *   管理端点（平台管理员或当前空间管理员）：全量重建 search_docs 投影（幂等）。
 */
@ApiTags('search')
@ApiBearerAuth()
@Controller('search')
export class SearchController {
  constructor(
    private readonly searchService: SearchService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      '统一检索（记忆/群聊消息/文档/Issue/任务；按调用者权限过滤，返回可引用 ref 与摘要片段）',
  })
  search(
    @Query('q') q: string | undefined,
    @Query('types') types: string | undefined,
    @Query('teamId') teamId: string | undefined,
    @Query('taskId') taskId: string | undefined,
    @Query('tags') tags: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: Request,
  ) {
    const userId = (req.user as { id?: string } | undefined)?.id;
    if (!userId) {
      throw new UnauthorizedException({
        code: 'AUTH_UNAUTHORIZED',
        message: '未认证或 token 无效',
      });
    }
    const query = (q ?? '').trim();
    if (!query) {
      throw new BadRequestException({
        code: SEARCH_ERRORS.QUERY_REQUIRED,
        message: '检索参数 q 不能为空',
      });
    }
    const parseList = (raw?: string): string[] | undefined => {
      if (!raw) return undefined;
      const list = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return list.length ? list : undefined;
    };
    let parsedLimit: number | undefined;
    if (limit !== undefined && limit !== '') {
      parsedLimit = Number(limit);
      if (!Number.isInteger(parsedLimit)) {
        throw new BadRequestException({
          code: SEARCH_ERRORS.LIMIT_INVALID,
          message: 'limit 须为正整数',
        });
      }
    }
    return this.searchService.searchForUser(userId, {
      query,
      types: parseList(types),
      teamId: teamId?.trim() || undefined,
      taskId: taskId?.trim() || undefined,
      tags: parseList(tags),
      limit: parsedLimit,
    });
  }

  @Post('reindex')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '全量重建检索投影（管理员；幂等，逐域按 id 游标重扫）',
  })
  reindex() {
    return backfillSearchIndex(this.prisma);
  }
}
