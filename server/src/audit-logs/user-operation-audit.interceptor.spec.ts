import { ExecutionContext, NotFoundException } from '@nestjs/common';
import { of, throwError, lastValueFrom } from 'rxjs';
import { AuditLogsService } from './audit-logs.service';
import { UserOperationAuditInterceptor } from './user-operation-audit.interceptor';

function makeContext(input: {
  method?: string;
  url?: string;
  routePath?: string;
  user?: { id?: string; username?: string; workspaceId?: string } | null;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  tenant?: { workspaceId?: string };
  statusCode?: number;
}): { ctx: ExecutionContext; res: { statusCode: number } } {
  const res = { statusCode: input.statusCode ?? 200 };
  const req = {
    method: input.method ?? 'POST',
    url: input.url ?? '/api/v1/models',
    originalUrl: input.url ?? '/api/v1/models',
    baseUrl: '',
    path: input.url ?? '/api/v1/models',
    route: input.routePath ? { path: input.routePath } : undefined,
    user:
      input.user === undefined
        ? { id: 'u_admin', username: 'admin', workspaceId: 'ws_a' }
        : input.user,
    tenant: input.tenant,
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body,
    headers: { 'content-type': 'application/json', 'user-agent': 'jest' },
    ip: '127.0.0.1',
  };
  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
  return { ctx, res };
}

describe('UserOperationAuditInterceptor', () => {
  let auditLogs: {
    recordBestEffort: jest.Mock;
    record: jest.Mock;
    recordUserOperation: jest.Mock;
  };
  let interceptor: UserOperationAuditInterceptor;

  beforeEach(() => {
    auditLogs = {
      recordBestEffort: jest.fn().mockResolvedValue(undefined),
      record: jest.fn(),
      recordUserOperation: jest.fn(),
    };
    interceptor = new UserOperationAuditInterceptor(
      auditLogs as unknown as AuditLogsService,
    );
  });

  it('已认证用户 POST 成功 → 自动记录 user_operation（动作/对象/脱敏 body）', async () => {
    const fixtureValue = 'fixture';
    const { ctx, res } = makeContext({
      method: 'POST',
      url: '/api/v1/models',
      routePath: '/api/v1/models',
      statusCode: 201,
      body: {
        providerID: 'qwen4',
        apiKey: fixtureValue,
        nested: { password: fixtureValue, name: 'ok' },
      },
    });
    const next = { handle: () => of({ id: 'md_0000000001' }) };

    await lastValueFrom(interceptor.intercept(ctx, next));

    expect(auditLogs.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_a',
        actorType: 'user',
        actorId: 'u_admin',
        category: 'user_operation',
        action: 'user.api.post.models',
        severity: 'info',
        target: 'models:md_0000000001',
        summary: 'admin 执行 POST models',
        metadata: expect.objectContaining({
          outcome: 'success',
          statusCode: 201,
          resultId: 'md_0000000001',
          body: expect.objectContaining({
            providerID: 'qwen4',
            apiKey: '[REDACTED]',
            nested: { password: '[REDACTED]', name: 'ok' },
          }),
        }),
      }),
    );
    expect(res.statusCode).toBe(201);
  });

  it('DELETE 携带路由参数且返回 404 → 记录 failure/warning + target 取参数 id', async () => {
    const { ctx } = makeContext({
      method: 'DELETE',
      url: '/api/v1/models/md_404',
      routePath: '/api/v1/models/:id',
      params: { id: 'md_404' },
    });
    const next = {
      handle: () =>
        throwError(() => new NotFoundException({ message: '模型不存在' })),
    };

    await expect(
      lastValueFrom(interceptor.intercept(ctx, next)),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(auditLogs.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.api.delete.models',
        severity: 'warning',
        target: 'models:md_404',
        summary: 'admin 执行 DELETE models/:id 失败（404）',
        metadata: expect.objectContaining({
          outcome: 'failure',
          statusCode: 404,
          error: '模型不存在',
        }),
      }),
    );
  });

  it('GET 读写?: 读操作不记录', async () => {
    const { ctx } = makeContext({
      method: 'GET',
      url: '/api/v1/models',
      routePath: '/api/v1/models',
    });
    await lastValueFrom(interceptor.intercept(ctx, { handle: () => of([]) }));
    expect(auditLogs.recordBestEffort).not.toHaveBeenCalled();
  });

  it('未认证请求（无 req.user）不记录', async () => {
    const { ctx } = makeContext({ user: null, method: 'POST' });
    await lastValueFrom(interceptor.intercept(ctx, { handle: () => of({}) }));
    expect(auditLogs.recordBestEffort).not.toHaveBeenCalled();
  });

  it('路由未提供 route.path 时从实际路径兜底派生动作', async () => {
    const { ctx } = makeContext({
      method: 'PATCH',
      url: '/api/v1/teams/tm_1/members/tmm_2',
      routePath: undefined,
      params: {},
    });
    await lastValueFrom(interceptor.intercept(ctx, { handle: () => of({}) }));
    expect(auditLogs.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.stringMatching(/^user\.api\.patch\./),
      }),
    );
  });
});
