import { Module } from '@nestjs/common';
import { PermissionGuard } from '../common/guards/permission.guard';
import { MetricsController } from './metrics.controller';
import { MetricsTokenGuard } from './metrics-token.guard';
import { ServerMetricsService } from './server-metrics.service';

/** Prometheus 指标模块：控制面业务聚合 `/api/v1/metrics`（Bearer METRICS_TOKEN）。 */
@Module({
  controllers: [MetricsController],
  providers: [ServerMetricsService, MetricsTokenGuard, PermissionGuard],
  exports: [ServerMetricsService],
})
export class MetricsModule {}
