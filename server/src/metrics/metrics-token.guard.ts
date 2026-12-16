import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

/**
 * Prometheus 抓取鉴权（`GET /api/v1/metrics`）。
 *
 * - 未配置 `METRICS_TOKEN` ⇒ 端点视为未启用（404 fail-closed，不裸奔）；
 * - 校验 `Authorization: Bearer <METRICS_TOKEN>`（常量时间比较）；
 * - 与用户 JWT / worker token 完全隔离（Prometheus 不需要用户身份）。
 */
@Injectable()
export class MetricsTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = (this.config.get<string>('METRICS_TOKEN') ?? '').trim();
    if (!expected) {
      throw new NotFoundException({
        code: 'METRICS_DISABLED',
        message: '指标端点未启用（未配置 METRICS_TOKEN）',
      });
    }
    const request = context.switchToHttp().getRequest<Request>();
    const header =
      typeof request.headers.authorization === 'string'
        ? request.headers.authorization
        : '';
    const given = `Bearer ${expected}`;
    const a = Buffer.from(header);
    const b = Buffer.from(given);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException({
        code: 'METRICS_TOKEN_INVALID',
        message: '指标端点鉴权失败',
      });
    }
    return true;
  }
}
