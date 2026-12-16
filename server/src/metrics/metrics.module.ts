import { Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller';
import { MetricsTokenGuard } from './metrics-token.guard';
import { ServerMetricsService } from './server-metrics.service';

/** Prometheus 指标模块：控制面业务聚合 `/api/v1/metrics`（Bearer METRICS_TOKEN）。 */
@Module({
  controllers: [MetricsController],
  providers: [ServerMetricsService, MetricsTokenGuard],
  exports: [ServerMetricsService],
})
export class MetricsModule {}
