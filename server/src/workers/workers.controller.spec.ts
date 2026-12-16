import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { AdminGuard } from '../users/admin.guard';
import { PrismaService } from '../prisma/prisma.service';
import { HeartbeatWorkerDto } from './dto/heartbeat-worker.dto';
import { RegisterWorkerDto } from './dto/register-worker.dto';
import { UpdateWorkerModelDto } from './dto/update-worker-model.dto';
import { WorkerTokenRequest } from './worker-token.guard';
import { WorkersController } from './workers.controller';
import { WorkerClient } from './worker.client';
import { WorkerMetricsService } from './worker-metrics.service';
import { WorkersService } from './workers.service';

describe('WorkersController', () => {
  let controller: WorkersController;
  let workerClientMock: { fetchFile: jest.Mock };
  let configMock: { get: jest.Mock };
  let workerMetricsMock: { catalog: jest.Mock; history: jest.Mock };
  let service: {
    register: jest.Mock;
    heartbeat: jest.Mock;
    findAll: jest.Mock;
    findOne: jest.Mock;
    updateDefaultModel: jest.Mock;
    requestRestart: jest.Mock;
    requestShutdown: jest.Mock;
    requestUpdate: jest.Mock;
    remove: jest.Mock;
  };

  beforeEach(async () => {
    workerClientMock = { fetchFile: jest.fn() };
    configMock = { get: jest.fn() };
    workerMetricsMock = { catalog: jest.fn(), history: jest.fn() };
    service = {
      register: jest.fn(),
      heartbeat: jest.fn(),
      findAll: jest.fn(),
      findOne: jest.fn(),
      updateDefaultModel: jest.fn(),
      requestRestart: jest.fn(),
      requestShutdown: jest.fn(),
      requestUpdate: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [WorkersController],
      providers: [
        { provide: WorkersService, useValue: service },
        // 控制器方法级 @UseGuards(WorkerTokenGuard) 会在 compile 时实例化 guard
        { provide: ConfigService, useValue: configMock },
        // GET /workers/register-token 的 @UseGuards(AdminGuard)（M0）
        AdminGuard,
        // 方法级 @UseGuards(PermissionGuard) 依赖 PrismaService + Reflector（compile 时实例化 guard）
        {
          provide: PrismaService,
          useValue: { user: { findUnique: jest.fn() } },
        },
        // 图片预览端点（GET /workers/file）注入 WorkerClient 去 worker 工作区取字节；
        // 本 spec 不测该端点，给空 mock 满足构造期解析即可。
        { provide: WorkerClient, useValue: workerClientMock },
        { provide: WorkerMetricsService, useValue: workerMetricsMock },
      ],
    }).compile();

    controller = module.get<WorkersController>(WorkersController);
  });

  it('POST /workers/register 以 guard 挂载的 workerToken 转发 register', async () => {
    const dto = new RegisterWorkerDto();
    dto.workerId = 'w_0000000001';
    dto.opencodeVersion = '1.18.14';
    dto.capabilities = { maxInstances: 2, skills: [], tools: [] };
    dto.load = { instances: 0 };
    service.register.mockResolvedValue({
      workerId: 'w_0000000001',
      heartbeatIntervalMs: 10000,
      serverTime: '2026-08-08T00:00:00.000Z',
    });

    const req = { workerToken: 'secret-token' } as WorkerTokenRequest;
    const result = await controller.register(req, dto);

    expect(service.register).toHaveBeenCalledWith('secret-token', dto);
    expect(result).toMatchObject({ workerId: 'w_0000000001' });
  });

  it('POST /workers/:id/heartbeat 转发 heartbeat', async () => {
    const dto: HeartbeatWorkerDto = {
      workerId: 'w_0000000001',
      load: { instances: 1 },
      health: 'ok',
    };
    service.heartbeat.mockResolvedValue({
      workerId: 'w_0000000001',
      status: 'online',
    });

    // F2 M2：controller 3 参数签名（id, req, dto），req.workerToken 由 guard 挂载后转发 service
    const req = { workerToken: 'secret-token' } as WorkerTokenRequest;
    const result = await controller.heartbeat('w_0000000001', req, dto);

    expect(service.heartbeat).toHaveBeenCalledWith(
      'w_0000000001',
      dto,
      'secret-token',
    );
    expect(result).toMatchObject({ status: 'online' });
  });

  it('GET /workers 转发 findAll 返回列表', async () => {
    const rows = [{ id: 'w_0000000001', status: 'online' }];
    service.findAll.mockResolvedValue(rows);

    expect(await controller.findAll()).toBe(rows);
  });

  it('GET /workers/:id 转发 findOne 返回详情', async () => {
    const detail = { id: 'w_0000000001', status: 'online' };
    service.findOne.mockResolvedValue(detail);

    expect(await controller.findOne('w_0000000001')).toBe(detail);
    expect(service.findOne).toHaveBeenCalledWith('w_0000000001');
  });

  it('C8：PATCH /workers/:id 转发 updateDefaultModel（DTO 透传，workers.edit 保护）', async () => {
    const dto: UpdateWorkerModelDto = {
      defaultModelId: 'opencode-go/deepseek-v4-flash',
    };
    const view = {
      id: 'w_0000000001',
      status: 'online',
      defaultModelId: 'opencode-go/deepseek-v4-flash',
    };
    service.updateDefaultModel.mockResolvedValue(view);

    const result = await controller.updateDefaultModel('w_0000000001', dto);

    expect(service.updateDefaultModel).toHaveBeenCalledWith(
      'w_0000000001',
      dto,
    );
    expect(result).toEqual(view);
  });

  it('C8：PATCH /workers/:id 支持 null（清除默认模型）', async () => {
    const dto: UpdateWorkerModelDto = { defaultModelId: null };
    service.updateDefaultModel.mockResolvedValue({
      id: 'w_0000000001',
      defaultModelId: null,
    });

    await controller.updateDefaultModel('w_0000000001', dto);

    expect(service.updateDefaultModel).toHaveBeenCalledWith('w_0000000001', {
      defaultModelId: null,
    });
  });

  it('UX-01：POST /workers/:id/restart 转发 requestRestart（workers.edit 保护）', async () => {
    service.requestRestart.mockResolvedValue({
      workerId: 'w_0000000001',
      command: 'restart',
      queued: true,
    });

    const result = await controller.requestRestart('w_0000000001');

    expect(service.requestRestart).toHaveBeenCalledWith('w_0000000001');
    expect(result).toMatchObject({
      workerId: 'w_0000000001',
      command: 'restart',
    });
  });

  it('UX-01：POST /workers/:id/shutdown 转发 requestShutdown（workers.edit 保护）', async () => {
    service.requestShutdown.mockResolvedValue({
      workerId: 'w_0000000001',
      command: 'shutdown',
      queued: true,
      status: 'offline',
    });

    const result = await controller.requestShutdown('w_0000000001');

    expect(service.requestShutdown).toHaveBeenCalledWith('w_0000000001');
    expect(result).toMatchObject({
      workerId: 'w_0000000001',
      status: 'offline',
    });
  });

  it('DELETE /workers/:id 转发 remove（workers.delete 保护）', async () => {
    service.remove.mockResolvedValue({ id: 'w_0000000001', deleted: true });

    const result = await controller.remove('w_0000000001');

    expect(service.remove).toHaveBeenCalledWith('w_0000000001');
    expect(result).toEqual({ id: 'w_0000000001', deleted: true });
  });

  // ── M0 止血：register-token 仅管理员可读 ─────────────────────────────────
  describe('GET /workers/register-token（平台级共享 token 收口到管理员）', () => {
    it('返回配置的 WORKER_TOKEN（安装向导拼 curl 用）', () => {
      configMock.get.mockReturnValue('shared-worker-token');

      expect(controller.getRegisterToken()).toEqual({
        token: 'shared-worker-token',
      });
      expect(configMock.get).toHaveBeenCalledWith(
        'WORKER_TOKEN',
        expect.anything(),
      );
    });

    it('挂 AdminGuard（不是 workers.view / PermissionGuard），且不是 @Public', () => {
      const handler = controller.getRegisterToken;
      const guards =
        (Reflect.getMetadata('__guards__', handler) as unknown[]) ?? [];
      expect(guards).toContain(AdminGuard);
      expect(guards).not.toContain(PermissionGuard);
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
      // 不再残留 workers.view 权限点（普通 member 也有该点，等于没拦）
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler),
      ).toBeUndefined();
    });
  });

  describe('POST /workers/:id/update（worker-self-update Todo 3）', () => {
    it('转发 requestUpdate，返回 {status,version}', async () => {
      service.requestUpdate.mockResolvedValue({
        status: 'pending',
        version: 'deploy-tag-2',
      });

      const result = await controller.requestUpdate('w_0000000001');

      expect(service.requestUpdate).toHaveBeenCalledWith('w_0000000001', false);
      expect(result).toEqual({ status: 'pending', version: 'deploy-tag-2' });
    });

    it('路由为 POST :id/update（与 :id/restart|:id/shutdown 同级，只吃一个 path 参数）', () => {
      const handler = controller.requestUpdate;
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':id/update');
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(1); // RequestMethod.POST
      // id + 可选 force 查询参数
      expect(handler.length).toBe(2);
    });

    it('守卫对齐管理型端点：workers.edit + PermissionGuard，且**不是** @Public', () => {
      const handler = controller.requestUpdate;
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler)).toBe(
        'workers.edit',
      );
      expect(
        (Reflect.getMetadata('__guards__', handler) as unknown[]) ?? [],
      ).toContain(PermissionGuard);
      // 关键回归：register/heartbeat 走 @Public + X-Worker-Token，本端点是管理员动作，
      // 绝不能是 @Public（否则任何共享 worker token 都能让别人机器换码重启）。
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    });

    it('权限点与既有 restart/shutdown 同一个（不新造权限点）', () => {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, controller.requestRestart),
      ).toBe('workers.edit');
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, controller.requestShutdown),
      ).toBe('workers.edit');
    });
  });

  // ── GET /workers/file（图片预览端点）──────────────────────────────────
  // 安全边界是本端点最需要钉死的部分：只放图片、只认绝对路径、找不到给 404。
  const fakeRes = () => {
    const res = {
      statusCode: 0,
      jsonBody: undefined as unknown,
      headers: {} as Record<string, string>,
      sent: undefined as unknown,
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      json(body: unknown) {
        res.jsonBody = body;
        return res;
      },
      setHeader(name: string, value: string) {
        res.headers[name] = value;
      },
      send(body: unknown) {
        res.sent = body;
        return res;
      },
    };
    return res;
  };

  it('GET /workers/file：相对路径 → 400 BAD_PATH', async () => {
    const res = fakeRes();
    await controller.getWorkerImage('relative/a.png', res as never);
    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as { code: string }).code).toBe('BAD_PATH');
  });

  it('GET /workers/file：非图片扩展名 → 400 UNSUPPORTED_TYPE（不放开任意文件读取）', async () => {
    const res = fakeRes();
    await controller.getWorkerImage('/data/.env', res as never);
    expect(res.statusCode).toBe(400);
    expect((res.jsonBody as { code: string }).code).toBe('UNSUPPORTED_TYPE');
  });

  it('GET /workers/file：命中在线 worker → 200 + 图片 Content-Type', async () => {
    service.findAll.mockResolvedValue([
      { id: 'w_1', status: 'online', capabilities: {} },
    ]);
    service.findOne.mockResolvedValue({
      id: 'w_1',
      capabilities: { baseUrl: 'http://worker', execPort: 4198 },
    });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    workerClientMock.fetchFile.mockResolvedValue(bytes);
    const res = fakeRes();
    await controller.getWorkerImage('/data/w/tasks/t_1/a.png', res as never);
    expect(res.statusCode).toBe(0); // 成功分支不写 status
    expect(res.headers['Content-Type']).toBe('image/png');
    expect(res.sent).toBe(bytes);
  });

  it('GET /workers/file：所有节点都没有该文件 → 404 FILE_NOT_FOUND', async () => {
    service.findAll.mockResolvedValue([
      { id: 'w_1', status: 'online', capabilities: {} },
    ]);
    service.findOne.mockResolvedValue({ id: 'w_1', capabilities: {} });
    workerClientMock.fetchFile.mockRejectedValue(new Error('404'));
    const res = fakeRes();
    await controller.getWorkerImage(
      '/data/w/tasks/t_1/missing.png',
      res as never,
    );
    expect(res.statusCode).toBe(404);
    expect((res.jsonBody as { code: string }).code).toBe('FILE_NOT_FOUND');
  });

  it('GET /workers/metrics/catalog 转发目录', async () => {
    const catalog = { metrics: [{ key: 'cpu_usage_ratio' }], ranges: ['1h'] };
    workerMetricsMock.catalog.mockReturnValue(catalog);
    expect(controller.getMetricsCatalog()).toBe(catalog);
  });

  it('GET /workers/:id/metrics 先校验节点存在再查历史', async () => {
    service.findOne.mockResolvedValue({ id: 'w_1' });
    workerMetricsMock.history.mockResolvedValue({
      workerId: 'w_1',
      series: [],
    });
    const res = await controller.getWorkerMetrics(
      'w_1',
      '1h',
      'cpu_usage_ratio',
    );
    expect(service.findOne).toHaveBeenCalledWith('w_1');
    expect(workerMetricsMock.history).toHaveBeenCalledWith(
      'w_1',
      '1h',
      'cpu_usage_ratio',
    );
    expect(res).toEqual({ workerId: 'w_1', series: [] });
  });
});
