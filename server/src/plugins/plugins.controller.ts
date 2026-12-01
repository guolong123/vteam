import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { memoryStorage } from 'multer';
import { Public } from '../auth/decorators/public.decorator';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { FileStorageService } from '../uploads/uploads.service';
import { FILE_SIZE_LIMIT } from '../uploads/uploads.constants';
import {
  WorkerTokenGuard,
  type WorkerTokenRequest,
} from '../workers/worker-token.guard';
import type { MemoryPluginFile } from './plugin-file.service';
import { CreatePluginDto } from './dto/create-plugin.dto';
import { UpdatePluginDto } from './dto/update-plugin.dto';
import { QueryPluginsDto } from './dto/query-plugins.dto';
import { PluginsService } from './plugins.service';

type AdminRequest = Request & { user?: { id?: string } };

const PLUGIN_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  limits: { fileSize: FILE_SIZE_LIMIT },
};

function workerIdOf(req: Request): string {
  const value = req.headers['x-worker-id'];
  const workerId = typeof value === 'string' ? value.trim() : '';
  if (!workerId) {
    throw new UnauthorizedException({
      code: 'WORKER_ID_REQUIRED',
      message: '缺少 X-Worker-Id',
    });
  }
  return workerId;
}

function workerSpaceIdOf(req: WorkerTokenRequest): string | undefined {
  return req.workerSpaceId;
}

@ApiTags('plugins')
@ApiBearerAuth()
@Controller()
export class PluginsController {
  constructor(private readonly plugins: PluginsService) {}

  @Get('plugins')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '插件列表（含各 Worker 安装状态）' })
  findAll(@Query() query: QueryPluginsDto) {
    return this.plugins.findAll(query);
  }

  @Get('plugins/:id')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '插件详情' })
  findOne(@Param('id') id: string) {
    return this.plugins.findOne(id);
  }

  @Post('plugins')
  @UseGuards(WorkspaceAdminGuard)
  @UseInterceptors(FileInterceptor('file', PLUGIN_UPLOAD_OPTIONS))
  @ApiConsumes('multipart/form-data', 'application/json')
  @ApiBody({
    type: CreatePluginDto,
    description: 'file 来源同时上传 file 字段（.ts/.js/.zip）',
  })
  @ApiOperation({ summary: '创建插件（文件上传或 npm/Git package spec）' })
  create(
    @Body() dto: CreatePluginDto,
    @UploadedFile() file: MemoryPluginFile | undefined,
    @Req() req: AdminRequest,
  ) {
    return this.plugins.create(dto, file, req.user?.id ?? 'system');
  }

  @Patch('plugins/:id')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '更新插件元数据、来源、options 或启停' })
  update(@Param('id') id: string, @Body() dto: UpdatePluginDto) {
    return this.plugins.update(id, dto);
  }

  @Post('plugins/:id/file')
  @UseGuards(WorkspaceAdminGuard)
  @UseInterceptors(FileInterceptor('file', PLUGIN_UPLOAD_OPTIONS))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: '替换文件（.ts/.js/.zip）' })
  @ApiOperation({ summary: '替换文件插件（.ts/.js/.zip）' })
  replaceFile(
    @Param('id') id: string,
    @UploadedFile() file: MemoryPluginFile | undefined,
  ) {
    return this.plugins.replaceFile(id, file);
  }

  @Delete('plugins/:id')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '删除插件并通知 Worker 卸载' })
  remove(@Param('id') id: string) {
    return this.plugins.remove(id);
  }

  @Post('plugins/:id/check')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '检查 npm/Git 插件更新' })
  check(@Param('id') id: string) {
    return this.plugins.requestCheck(id);
  }

  @Post('plugins/:id/update')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '更新 npm/Git 插件' })
  updatePlugin(@Param('id') id: string) {
    return this.plugins.requestUpdate(id);
  }

  @Public()
  @UseGuards(WorkerTokenGuard)
  @Get('worker/plugins')
  @ApiHeader({ name: 'X-Worker-Token', required: true })
  @ApiHeader({ name: 'X-Worker-Id', required: true })
  @ApiOperation({ summary: 'Worker 拉取插件配置' })
  listForWorker(@Req() req: WorkerTokenRequest) {
    return this.plugins.listForWorker(workerIdOf(req), workerSpaceIdOf(req));
  }

  @Public()
  @UseGuards(WorkerTokenGuard)
  @Get('worker/plugins/:id/file')
  @ApiHeader({ name: 'X-Worker-Token', required: true })
  @ApiHeader({ name: 'X-Worker-Id', required: true })
  @ApiOperation({ summary: 'Worker 下载插件文件' })
  async readFile(
    @Param('id') id: string,
    @Req() req: WorkerTokenRequest,
    @Res() res: Response,
  ) {
    const { fileName, buffer } = await this.plugins.readFileForWorker(
      workerIdOf(req),
      id,
      workerSpaceIdOf(req),
    );
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      FileStorageService.buildDownloadDisposition(fileName),
    );
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  }
}
