import { Controller, Get, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { MetricsTokenGuard } from './metrics-token.guard';
import { ServerMetricsService } from './server-metrics.service';

/**
 * Prometheus 抓取端点：`GET /api/v1/metrics`。
 *
 * 鉴权：`Authorization: Bearer <METRICS_TOKEN>`（MetricsTokenGuard；未配置 token 时 404）。
 * 内容：控制面业务聚合指标（Worker 池 / 任务 / 会话 / Issue / 模型用量与成本等）。
 * 与用户 JWT 完全隔离；基础数据每 30s 重新聚合缓存。
 */
@ApiTags('metrics')
@Controller('metrics')
export class MetricsController {
  constructor(private readonly serverMetrics: ServerMetricsService) {}

  /**
   * GET /api/v1/metrics/overview：运行监控页使用的结构化指标快照
   * （与 /api/v1/metrics 同源，但走用户 JWT + workers.view 权限，供浏览器直接消费）。
   */
  @Get('overview')
  @ApiBearerAuth()
  @UseGuards(PermissionGuard)
  @RequirePermission('workers.view')
  @ApiOperation({ summary: '运行监控页指标快照（workers.view）' })
  getOverview() {
    return this.serverMetrics.getOverview();
  }

  @Public()
  @UseGuards(MetricsTokenGuard)
  @Get()
  @ApiOperation({ summary: 'Prometheus 指标（Bearer METRICS_TOKEN）' })
  async prometheus(@Res() res: Response): Promise<void> {
    const text = await this.serverMetrics.getPrometheusText();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(text);
  }
}
