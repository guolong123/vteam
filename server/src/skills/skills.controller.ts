import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { WorkerOrJwtAllowed } from '../auth/decorators/worker-or-jwt.decorator';
import { SKILL_ERRORS } from '../common/constants/skill.constants';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { WorkerOrJwtGuard } from '../workers/worker-or-jwt.guard';
import { QuerySkillsDto } from './dto/query-skills.dto';
import { UpdateSkillDto } from './dto/update-skill.dto';
import { UpdateSkillStatusDto } from './dto/update-skill-status.dto';
import {
  parseSkillMarkdown,
  UploadedSkillFile,
} from './skill-frontmatter.util';
import { SkillsService, SKILL_VERSION_NOT_FOUND } from './skills.service';

/** SKILL.md 单文件上传上限（内存存储，frontmatter + 正文通常 < 100KB）。 */
const SKILL_FILE_SIZE_LIMIT = 100 * 1024;

/**
 * Skill 端点（T1 重构对齐 09 篇 §3.8）。
 * - POST /api/v1/skills：multipart/form-data 上传 SKILL.md（FileInterceptor，内存存储）→ 201 默认停用
 * - GET /api/v1/skills：enabled 过滤 + 分页；成员只读可见已启用，admin 全量
 * - GET /api/v1/skills/:id/content：SKILL.md 全文（T4b worker 注入拉取；X-Worker-Token 或用户 JWT）
 * - PATCH /api/v1/skills/:id/status：{enabled} 启停专用端点
 * - PATCH /api/v1/skills/:id：{name?, description?, content?} 编辑元信息/内容（UX-15，JSON body，
 *   name/description 同步重写 content frontmatter，维持 DB 列与注入原文一致）
 * - POST /api/v1/skills/:id/rollback/:version：回滚到历史版本（P3 append-as-new，skills.edit）
 * - DELETE /api/v1/skills/:id：物理删除技能（skills.edit；同事务清角色绑定，版本级联）
 * 鉴权：全局 JwtAuthGuard（APP_GUARD）兜底认证；写端点挂 PermissionGuard +
 * 同资源权限点（POST → skills.create、PATCH status → skills.edit，CONF-03 读写守卫
 * 语义一致，替代原 AdminGuard 的 users.manage 语义倒挂）；
 * 读取端点（GET /、GET /:id/content）挂 @Public() + WorkerOrJwtGuard + PermissionGuard——
 * worker 可用 X-Worker-Token 拉取（WorkerOrJwtGuard 挂 request.workerToken，PermissionGuard 放行），
 * 用户走 JWT + skills.view 权限点（ISSUE-006：8 资源矩阵「技能工具」行，受限角色无 skills.view 则 403）。
 */
@ApiTags('skills')
@ApiBearerAuth()
@Controller('skills')
export class SkillsController {
  constructor(private readonly skillsService: SkillsService) {}

  /**
   * 技能列表（enabled 过滤 + name 搜索 + 分页）。
   * GET /api/v1/skills?enabled=true&name=git&page=1&pageSize=20 → 200 {items, total, page, pageSize}
   * 成员只读：service 内强制 enabled=true；admin 遵循 query.enabled（缺省全量）。
   * worker（X-Worker-Token）拉取：service viewer 为空不强制过滤，显式带 enabled=true 即只取启用技能。
   */
  @WorkerOrJwtAllowed()
  @UseGuards(WorkerOrJwtGuard, PermissionGuard)
  @RequirePermission('skills.view')
  @Get()
  @ApiOperation({
    summary: '技能列表（enabled 过滤 + 分页；成员只读可见已启用）',
  })
  findAll(@Query() query: QuerySkillsDto, @Req() req: Request) {
    const viewer = req.user as { id?: string } | undefined;
    return this.skillsService.findAll(
      query,
      viewer?.id ? { id: viewer.id } : undefined,
    );
  }

  /**
   * 技能 SKILL.md 全文（T4b worker 注入拉取：GET /skills（enabled=true）→ 逐个拉 content → 写盘）。
   * GET /api/v1/skills/:id/content → 200 {id, name, content}；不存在 → 404 SKILL_NOT_FOUND。
   * 鉴权：X-Worker-Token 或用户 JWT 任一通过即可（skill 内容本身是下发到 worker/模型的指令文本）。
   */
  @WorkerOrJwtAllowed()
  @UseGuards(WorkerOrJwtGuard, PermissionGuard)
  @RequirePermission('skills.view')
  @Get(':id/content')
  @ApiOperation({ summary: '技能 SKILL.md 全文（worker 注入拉取）' })
  findContent(@Param('id') id: string) {
    return this.skillsService.findContent(id);
  }

  /**
   * 上传 SKILL.md 注册技能（multipart/form-data，默认停用）。
   * POST /api/v1/skills（file 字段）→ 201 + Skill 对象；
   * 缺 file → 400 SKILL_FILE_REQUIRED；frontmatter 非法 → 400 SKILL_FRONTMATTER_INVALID；
   * name 重复 → 409 SKILL_NAME_EXISTS。
   */
  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission('skills.create')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: SKILL_FILE_SIZE_LIMIT },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'SKILL.md 技能包',
        },
      },
    },
  })
  @ApiOperation({ summary: '上传 SKILL.md 注册技能（multipart，默认停用）' })
  create(@UploadedFile() file: UploadedSkillFile | undefined) {
    if (!file) {
      throw new BadRequestException({
        code: SKILL_ERRORS.SKILL_FILE_REQUIRED,
        message: '缺少 file 文件（SKILL.md 技能包）',
      });
    }
    const raw = file.buffer.toString('utf-8');
    const { frontmatter, content } = parseSkillMarkdown(raw);
    return this.skillsService.create({ frontmatter, content, file });
  }

  /**
   * 编辑技能（UX-15：元信息 + 内容，JSON body 非 multipart）。
   * PATCH /api/v1/skills/:id {name?, description?, content?} → 200 + Skill 对象；
   * 全空 → 400 SKILL_UPDATE_EMPTY；不存在 → 404 SKILL_NOT_FOUND；
   * name 重复（排除自身）→ 409 SKILL_NAME_EXISTS；content 非法 → 400 SKILL_FRONTMATTER_INVALID。
   * name/description 更新会同步重写 content frontmatter，维持注入原文与列表元信息一致。
   */
  @Patch(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission('skills.edit')
  @ApiOperation({
    summary:
      '编辑技能元信息/内容（{name?, description?, content?}，skills.edit）',
  })
  update(@Param('id') id: string, @Body() dto: UpdateSkillDto) {
    return this.skillsService.update(id, dto);
  }

  /**
   * 回滚技能到历史版本（P3：append-as-new，历史内容作为新版本追加，currentVersion +1）。
   * POST /api/v1/skills/:id/rollback/:version → 200 + Skill 对象；
   * version 非正整数 → 400 SKILL_VERSION_NOT_FOUND；技能不存在 → 404 SKILL_NOT_FOUND；
   * 版本行缺失 → 404 SKILL_VERSION_NOT_FOUND。守卫与 PATCH 编辑端点一致（skills.edit）。
   */
  @Post(':id/rollback/:version')
  @UseGuards(PermissionGuard)
  @RequirePermission('skills.edit')
  @ApiOperation({
    summary: '回滚技能到历史版本（内容作为新版本追加，skills.edit）',
  })
  rollback(@Param('id') id: string, @Param('version') version: string) {
    const v = Number(version);
    if (!Number.isInteger(v) || v < 1) {
      throw new BadRequestException({
        code: SKILL_VERSION_NOT_FOUND,
        message: `技能版本「${version}」非法（须为正整数）`,
      });
    }
    return this.skillsService.rollback(id, v);
  }

  /**
   * 启用/停用技能（启停专用端点，替代 DELETE）。
   * PATCH /api/v1/skills/:id/status {enabled} → 200 + Skill 对象；不存在 → 404 SKILL_NOT_FOUND。
   */
  @Patch(':id/status')
  @UseGuards(PermissionGuard)
  @RequirePermission('skills.edit')
  @ApiOperation({
    summary: '启用/停用技能（{enabled}，skills.edit；替代物理删除）',
  })
  updateStatus(@Param('id') id: string, @Body() dto: UpdateSkillStatusDto) {
    return this.skillsService.updateStatus(id, dto.enabled);
  }

  /**
   * 物理删除技能（人工管理与 MCP skill_delete 共用同一 service 方法）。
   * DELETE /api/v1/skills/:id → 200 {id, deleted:true}；不存在 → 404 SKILL_NOT_FOUND。
   * 角色绑定同事务清理、历史版本级联删除，删除后广播 reload-config。
   */
  @Delete(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission('skills.edit')
  @ApiOperation({ summary: '物理删除技能（skills.edit；清绑定+版本级联）' })
  remove(@Param('id') id: string) {
    return this.skillsService.remove(id);
  }
}
