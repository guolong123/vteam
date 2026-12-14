import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import {
  WorkerTokenGuard,
  type WorkerTokenRequest,
} from '../workers/worker-token.guard';
import { McpProxyService } from './mcp-proxy.service';

/**
 * MCP 凭证代理端点（worker 专用）。
 *
 * `@Public()` 跳过全局 JWT 守卫，`WorkerTokenGuard` 独立校验 `X-Worker-Token`；
 * `X-Worker-Id` 用于把 `_meta` 里的会话绑定到具体 worker。
 */
@ApiTags('mcp-proxy')
@Controller('mcp-proxy')
export class McpProxyController {
  constructor(private readonly service: McpProxyService) {}

  @Public()
  @UseGuards(WorkerTokenGuard)
  @Post(':serverId')
  @HttpCode(200)
  @ApiHeader({ name: 'X-Worker-Token', required: true })
  @ApiHeader({ name: 'X-Worker-Id', required: true })
  @ApiOperation({
    summary: 'MCP 凭证代理（worker 鉴权，按 _meta sessionID 注入上游凭证）',
  })
  async handle(
    @Param('serverId') serverId: string,
    @Body() body: unknown,
    @Req() req: WorkerTokenRequest & Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    const workerId = String(req.headers['x-worker-id'] ?? '').trim();
    if (!workerId) {
      throw new UnauthorizedException({
        code: 'WORKER_ID_REQUIRED',
        message: '缺少 X-Worker-Id',
      });
    }

    // 客户端断开 → 取消上游调用，避免幽灵执行。
    const disconnect = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) disconnect.abort();
    });
    req.on('aborted', () => disconnect.abort());

    const out = await this.service.handle(body, {
      serverId,
      workerId,
      workerSpaceId: req.workerSpaceId,
      signal: disconnect.signal,
    });
    res.status(out.status);
    return out.body;
  }
}
