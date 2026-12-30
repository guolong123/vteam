import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { getRequestId } from '../common/request-context/request-context';
import { AuditLogsService } from './audit-logs.service';

/**
 * 用户操作审计拦截器（全局 APP_INTERCEPTOR）。
 *
 * 覆盖范围：所有携带登录用户（`req.user.id`）的写请求（POST/PUT/PATCH/DELETE）。
 * 自动记录成功与失败，后续新增业务端点无需逐个埋点即可进入审计日志：
 * - category=user_operation，actorType=user，actorId=req.user.id
 * - action 由 HTTP 方法与路由字面量派生：`user.api.<method>.<resource>...`
 * - target 优先取路由参数值（`resource:paramId`），否则取响应体 id，再退回 resource
 * - metadata 含 method/path/route/query/params/脱敏 body/状态码/耗时/结果 id/错误摘要
 *
 * 安全约束：
 * - 仅记录已认证用户；worker/公开端点（无 req.user）不记录；
 * - GET/HEAD/OPTIONS 读操作不记录；
 * - body/query 递归脱敏（password/token/secret/key/authorization/credential 等）并截断；
 * - 写入失败仅告警，不阻断业务请求。
 */
@Injectable()
export class UserOperationAuditInterceptor implements NestInterceptor {
  constructor(private readonly auditLogs: AuditLogsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const http = context.switchToHttp();
    const req = http.getRequest<
      Request & {
        user?: {
          id?: string;
          username?: string;
          workspaceId?: string;
        };
        tenant?: { workspaceId?: string };
        route?: { path?: string };
      }
    >();
    const res = http.getResponse<Response>();
    const method = (req.method ?? '').toUpperCase();
    const user = req.user;
    if (!user?.id || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return next.handle();
    }

    const routePath = this.resolveRoutePath(req);
    const action = this.resolveAction(method, routePath);
    const resource = this.resolveResource(routePath);
    const params =
      req.params && typeof req.params === 'object'
        ? (req.params as Record<string, unknown>)
        : {};
    const startedAt = Date.now();
    const baseMetadata: Record<string, unknown> = {
      requestId: getRequestId(),
      method,
      path: String(req.originalUrl ?? req.url ?? '').split('?')[0],
      route: routePath,
      query: sanitize(req.query),
      params: sanitize(params),
      body: sanitize(req.body),
      contentType: req.headers?.['content-type'],
      ip: req.ip,
      userAgent:
        typeof req.headers?.['user-agent'] === 'string'
          ? req.headers['user-agent'].slice(0, 200)
          : undefined,
    };

    const record = (
      outcome: 'success' | 'failure',
      statusCode: number,
      error?: string,
      resultId?: string,
    ): void => {
      const firstParam = Object.values(params).find(
        (v) => typeof v === 'string' && v.trim() !== '',
      );
      const target = firstParam
        ? `${resource}:${String(firstParam)}`
        : resultId
          ? `${resource}:${resultId}`
          : resource;
      const actorLabel = user.username || user.id;
      const summary =
        outcome === 'failure'
          ? `${actorLabel} 执行 ${method} ${routePath} 失败（${statusCode}）`
          : `${actorLabel} 执行 ${method} ${routePath}`;
      void this.auditLogs.recordBestEffort({
        workspaceId: req.tenant?.workspaceId ?? user.workspaceId,
        actorType: 'user',
        actorId: user.id as string,
        action,
        category: 'user_operation',
        severity:
          outcome === 'failure'
            ? statusCode >= 500
              ? 'error'
              : 'warning'
            : 'info',
        target,
        summary,
        metadata: {
          ...baseMetadata,
          outcome,
          statusCode,
          durationMs: Date.now() - startedAt,
          ...(resultId ? { resultId } : {}),
          ...(error ? { error } : {}),
        },
      });
    };

    return next.handle().pipe(
      tap({
        next: (result: unknown) => {
          const statusCode =
            res.statusCode && res.statusCode >= 200
              ? res.statusCode
              : method === 'POST'
                ? 201
                : 200;
          record('success', statusCode, undefined, extractResultId(result));
        },
        error: (err: unknown) => {
          const statusCode =
            typeof (err as { getStatus?: () => number })?.getStatus ===
            'function'
              ? (err as { getStatus: () => number }).getStatus()
              : typeof (err as { status?: number })?.status === 'number'
                ? (err as { status: number }).status
                : 500;
          const response = (err as { response?: { message?: unknown } })
            ?.response;
          const rawMessage =
            typeof response?.message === 'string'
              ? response.message
              : response?.message !== undefined
                ? JSON.stringify(response.message)
                : err instanceof Error
                  ? err.message
                  : String(err);
          record('failure', statusCode, rawMessage.slice(0, 500));
        },
      }),
    );
  }

  /** 取路由模板（Express route.path 优先；去掉 /api/v1 前缀与首尾斜杠）。 */
  private resolveRoutePath(
    req: Request & { route?: { path?: string } },
  ): string {
    const raw =
      req.route?.path ??
      `${req.baseUrl ?? ''}${req.path ?? req.url ?? ''}`.split('?')[0];
    return String(raw)
      .replace(/^\/api\/v1(?=\/|$)/i, '')
      .replace(/^\/+|\/+$/g, '');
  }

  private resolveResource(routePath: string): string {
    const literal = routePath
      .split('/')
      .find((seg) => seg && !seg.startsWith(':') && seg !== '*');
    return literal || 'unknown';
  }

  /** user.api.<method>.<literal resource segments>（忽略 :param 段与 api/v1 前缀）。 */
  private resolveAction(method: string, routePath: string): string {
    const segments = routePath
      .split('/')
      .filter(
        (seg) =>
          seg &&
          !seg.startsWith(':') &&
          seg !== '*' &&
          !/^(api|v1)$/i.test(seg),
      )
      .map((seg) => seg.replace(/[^a-zA-Z0-9_-]/g, ''))
      .filter(Boolean);
    const action = `user.api.${method.toLowerCase()}.${segments.join('.') || 'unknown'}`;
    return action.length > 128 ? action.slice(0, 128) : action;
  }
}

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|authorization|cookie|credential|api[-_]?key|private[-_]?key)/i;

function isSensitiveKey(key: string): boolean {
  return key.toLowerCase() === 'key' || SENSITIVE_KEY_RE.test(key);
}

/** 递归脱敏 + 截断，避免密钥/大请求体写入审计元数据。 */
function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (Array.isArray(value)) {
    if (depth >= 3) return '[Array]';
    return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  }
  if (typeof value === 'object') {
    if (depth >= 4) return '[Object]';
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (count >= 30) {
        out._truncated = true;
        break;
      }
      out[key] = isSensitiveKey(key) ? '[REDACTED]' : sanitize(item, depth + 1);
      count += 1;
    }
    return out;
  }
  return undefined;
}

function extractResultId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return undefined;
  }
  const rec = result as Record<string, unknown>;
  if (typeof rec.id === 'string' && rec.id.trim() !== '') return rec.id;
  const data = rec.data;
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof (data as Record<string, unknown>).id === 'string'
  ) {
    return (data as Record<string, unknown>).id as string;
  }
  return undefined;
}
