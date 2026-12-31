import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { PrismaService } from '../prisma/prisma.service';
import { MigrateSessionDto } from './dto/migrate-session.dto';
import { SessionMigrationService } from './session-migration.service';

/**
 * 会话迁移手动 API（T8，全局前缀 /api/v1）。
 *
 * - POST /api/v1/sessions/:id/migrate-worker：把指定会话手动迁移到目标 worker。
 *   鉴权：用户 JWT（全局 JwtAuthGuard）+ PermissionGuard('workers.edit')——
 *   与 worker 管理型动作（restart/shutdown/update）同级，刻意不用 @Public。
 *   状态码语义：
 *     - 404 SESSION_NOT_FOUND：会话不存在；
 *     - 404 WORKER_NOT_FOUND：目标 worker 不存在；
 *     - 200 + SessionMigrationResult：其余所有结果（含 migrated:false 的闸门拒绝，
 *       如 disabled / busy / locked / pending_questions / degraded / export_failed
 *       等，以及目标 worker 离线/版本不一致），便于前端展示 reason/error；
 *       服务本身永不抛错。
 * - GET /api/v1/sessions/:id/migrations：该会话最近 20 条迁移记录（createdAt desc）。
 *   鉴权：用户 JWT + PermissionGuard('workers.view')；会话不存在 → 404。
 *   返回 { items }（记录不含 transcript 正文）。
 */
@ApiTags('sessions')
@ApiBearerAuth()
@Controller('sessions')
export class SessionMigrationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionMigration: SessionMigrationService,
  ) {}

  @Post(':id/migrate-worker')
  @UseGuards(PermissionGuard)
  @RequirePermission('workers.edit')
  @ApiOperation({
    summary: '手动迁移会话到目标 worker（workers.edit；闸门拒绝返回 200 + migrated:false）',
  })
  async migrateWorker(
    @Param('id') id: string,
    @Body() dto: MigrateSessionDto,
  ) {
    const session = await this.prisma.session.findUnique({
      where: { id },
      select: {
        id: true,
        workerId: true,
        instanceRef: true,
        busyState: true,
      },
    });
    if (!session) {
      throw new NotFoundException({
        code: 'SESSION_NOT_FOUND',
        message: `会话 ${id} 不存在`,
      });
    }
    const worker = await this.prisma.worker.findUnique({
      where: { id: dto.workerId },
      select: { id: true },
    });
    if (!worker) {
      throw new NotFoundException({
        code: 'WORKER_NOT_FOUND',
        message: `worker ${dto.workerId} 不存在`,
      });
    }
    return this.sessionMigration.migrateIfNeeded({
      session: {
        id: session.id,
        workerId: session.workerId,
        instanceRef: session.instanceRef,
        busyState: session.busyState,
      },
      targetWorkerId: dto.workerId,
      trigger: 'manual',
    });
  }

  @Get(':id/migrations')
  @UseGuards(PermissionGuard)
  @RequirePermission('workers.view')
  @ApiOperation({ summary: '会话迁移记录（最近 20 条，createdAt desc；workers.view）' })
  async listMigrations(@Param('id') id: string) {
    const session = await this.prisma.session.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!session) {
      throw new NotFoundException({
        code: 'SESSION_NOT_FOUND',
        message: `会话 ${id} 不存在`,
      });
    }
    const items = await this.prisma.sessionMigration.findMany({
      where: { sessionId: id },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return { items };
  }
}
