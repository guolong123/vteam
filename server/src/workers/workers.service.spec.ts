import { NotFoundException, NotImplementedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { CredentialCryptoService } from '../common/credential-crypto.service';
import { ModelsService } from '../models/models.service';
import { HeartbeatWorkerDto } from './dto/heartbeat-worker.dto';
import { RegisterWorkerDto } from './dto/register-worker.dto';
import { UpdateWorkerModelDto } from './dto/update-worker-model.dto';
import {
  WORKER_ERRORS,
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_OFFLINE_TIMEOUT_MS,
  WORKER_STATUS,
} from './workers.constants';
import { WorkersService } from './workers.service';
import { runWithTenant } from '../common/tenant/tenant-context';
import {
  WORKER_COMMAND_TYPES,
  workerAgentPoliciesStale,
  workerSupportsAgentPolicies,
} from './workers.service';

jest.mock('bcrypt', () => ({
  hash: jest.fn(),
  compare: jest.fn(),
}));
import * as bcrypt from 'bcrypt';
const mockBcryptHash = bcrypt.hash as jest.Mock;
const mockBcryptCompare = bcrypt.compare as jest.Mock;

describe('WorkersService', () => {
  let service: WorkersService;
  let prisma: {
    workspace: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
    };
    worker: {
      upsert: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      delete: jest.Mock;
    };
    workerModelAvailability: {
      deleteMany: jest.Mock;
    };
    taskGroupInstance: {
      deleteMany: jest.Mock;
    };
    session: {
      updateMany: jest.Mock;
      findMany: jest.Mock;
    };
    agent: {
      updateMany: jest.Mock;
    };
    modelCredential: {
      findMany: jest.Mock;
    };
    teamMember: {
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
    team: {
      updateMany: jest.Mock;
    };
    gitRepoGrant: {
      findMany: jest.Mock;
    };
    gitRepo: {
      findMany: jest.Mock;
      count: jest.Mock;
    };
    gitCredential: {
      findMany: jest.Mock;
      count: jest.Mock;
    };
    plugin: {
      findMany: jest.Mock;
    };
    pluginWorkerState: {
      upsert: jest.Mock;
      deleteMany: jest.Mock;
    };
    workerMetricSample: {
      create: jest.Mock;
    };
    $transaction: jest.Mock;
    $queryRawUnsafe: jest.Mock;
  };
  let mcpServers: { applyHeartbeatStatus: jest.Mock };
  let credentialCrypto: { decrypt: jest.Mock; encrypt: jest.Mock };
  let modelsService: {
    syncFromWorkerCapabilities: jest.Mock;
    syncLiveModels: jest.Mock;
    findCatalogByRef: jest.Mock;
    getLocalProviderConfigs: jest.Mock;
  };

  /** 构造一个 Worker 行（prisma findMany/findUnique 返回值）。 */
  const workerRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'w_0000000001',
    name: 'worker-1',
    opencodeVersion: '1.18.14',
    capabilities: { maxInstances: 5, skills: ['coding'], tools: ['git'] },
    load: { instances: 1 },
    status: WORKER_STATUS.ONLINE,
    tokenHash: 'hashed-token',
    lastHeartbeatAt: new Date('2026-08-08T00:00:00Z'),
    registeredAt: new Date('2026-08-08T00:00:00Z'),
    defaultModelId: null,
    ...overrides,
  });

  const registerDto = () => {
    const dto = new RegisterWorkerDto();
    dto.workerId = 'w_0000000001';
    dto.name = 'worker-1';
    dto.opencodeVersion = '1.18.14';
    dto.capabilities = { maxInstances: 5, skills: ['coding'], tools: ['git'] };
    dto.load = { instances: 1 };
    return dto;
  };

  beforeEach(async () => {
    mockBcryptHash.mockReset().mockResolvedValue('hashed-token');
    mockBcryptCompare.mockReset().mockResolvedValue(true);
    prisma = {
      workspace: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      worker: {
        upsert: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      workerModelAvailability: {
        deleteMany: jest.fn(),
      },
      taskGroupInstance: {
        deleteMany: jest.fn(),
      },
      session: {
        updateMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      agent: {
        updateMany: jest.fn(),
      },
      modelCredential: {
        findMany: jest.fn(),
      },
      teamMember: {
        findMany: jest.fn(),
        updateMany: jest.fn(),
      },
      team: {
        updateMany: jest.fn(),
      },
      gitRepoGrant: {
        findMany: jest.fn(),
      },
      gitRepo: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      gitCredential: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      plugin: {
        findMany: jest.fn(),
      },
      pluginWorkerState: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
      workerMetricSample: {
        create: jest.fn(),
      },
      $transaction: jest.fn(),
      $queryRawUnsafe: jest.fn(),
    };
    // remove 事务默认原样执行 batch 数组（各操作 mock 已就位）
    // PrismaPromise 是 thenable 而非函数，`await op` 即可触发其 then（mock 返回 undefined 亦安全）
    prisma.$transaction.mockImplementation(async (ops: unknown[]) => {
      for (const op of ops as unknown[]) {
        await (op as Promise<unknown>);
      }
    });

    mcpServers = { applyHeartbeatStatus: jest.fn() };
    credentialCrypto = {
      decrypt: jest.fn().mockReturnValue('sk-raw-token'),
      encrypt: jest.fn().mockReturnValue('enc-token-ref'),
    };
    modelsService = {
      syncFromWorkerCapabilities: jest.fn().mockResolvedValue(2),
      syncLiveModels: jest
        .fn()
        .mockResolvedValue({ synced: 0, disabled: 0, liveModels: [] }),
      findCatalogByRef: jest.fn().mockResolvedValue({
        id: 'md_0000000001',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        enabled: true,
      }),
      getLocalProviderConfigs: jest.fn().mockResolvedValue({}),
    };
    prisma.modelCredential.findMany.mockResolvedValue([]);
    prisma.gitRepo.findMany.mockResolvedValue([]);
    prisma.gitRepo.count.mockResolvedValue(0);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WorkersService,
        { provide: PrismaService, useValue: prisma },
        { provide: McpServersService, useValue: mcpServers },
        { provide: CredentialCryptoService, useValue: credentialCrypto },
        { provide: ModelsService, useValue: modelsService },
      ],
    }).compile();

    service = module.get<WorkersService>(WorkersService);
  });

  describe('dispatchModelCredentials 共享节点凭据隔离', () => {
    it('定向下发时按请求空间过滤：只给本空间 worker，不把 A 空间 key 发给 B 空间节点', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_a' }]);
      const count = await runWithTenant(
        { workspaceId: 'ws_a', mode: 'request' },
        () =>
          service.dispatchModelCredentials(
            [{ providerID: 'anthropic', key: 'sk-a' }],
            ['w_a', 'w_b'],
          ),
      );
      expect(count).toBe(1);
      const calls = prisma.worker.findMany.mock.calls;
      expect(calls.at(-1)?.[0]).toMatchObject({
        where: { workspaceId: 'ws_a' },
      });
    });
  });

  describe('register 加入码（非默认空间强制）', () => {
    const JOIN = 'wjt_join-token-for-test';
    const hash = (s: string) =>
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('crypto').createHash('sha256').update(s).digest('hex');

    it('非默认空间缺加入码 → 403 WORKER_JOIN_TOKEN_INVALID', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      prisma.workspace.findUnique.mockResolvedValue({
        workerJoinTokenHash: hash(JOIN),
      });
      const dto = registerDto();
      dto.workspaceId = 'ws_b';

      await expect(service.register('secret-token', dto)).rejects.toMatchObject(
        {
          response: { code: 'WORKER_JOIN_TOKEN_INVALID' },
        },
      );
    });

    it('非默认空间携带错误的加入码 → 403', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      prisma.workspace.findUnique.mockResolvedValue({
        workerJoinTokenHash: hash(JOIN),
      });
      const dto = registerDto();
      dto.workspaceId = 'ws_b';
      dto.joinToken = 'wjt_wrong';

      await expect(service.register('secret-token', dto)).rejects.toMatchObject(
        {
          response: { code: 'WORKER_JOIN_TOKEN_INVALID' },
        },
      );
    });

    it('非默认空间携带正确加入码 → 注册成功', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      prisma.workspace.findUnique.mockResolvedValue({
        workerJoinTokenHash: hash(JOIN),
      });
      prisma.worker.upsert.mockResolvedValue(
        workerRow({ workspaceId: 'ws_b' }),
      );
      const dto = registerDto();
      dto.workspaceId = 'ws_b';
      dto.joinToken = JOIN;

      const result = await service.register('secret-token', dto);
      expect(result.workerId).toBe('w_0000000001');
      expect(prisma.worker.upsert).toHaveBeenCalled();
    });

    it('默认空间不需要加入码（单租户向后兼容）', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();

      const result = await service.register('secret-token', dto);
      expect(result.workerId).toBe('w_0000000001');
      expect(prisma.workspace.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('register（WorkerRegistry）', () => {
    it('新 worker 走 upsert create：tokenHash=bcrypt(token)、status=online、lastHeartbeatAt=now，返回协议字段', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();

      const result = await service.register('secret-token', dto);

      expect(mockBcryptHash).toHaveBeenCalledWith('secret-token', 10);
      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.where).toEqual({ id: 'w_0000000001' });
      expect(args.create).toMatchObject({
        id: 'w_0000000001',
        name: 'worker-1',
        opencodeVersion: '1.18.14',
        capabilities: { maxInstances: 5 },
        tokenHash: 'hashed-token',
        status: WORKER_STATUS.ONLINE,
      });
      expect(args.create.lastHeartbeatAt).toBeInstanceOf(Date);
      expect(result).toEqual({
        workerId: 'w_0000000001',
        heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
        serverTime: expect.any(String),
        maxInstances: 5,
      });
    });

    it('T18：上报的原始版本串（opencode v2.0.28）→ 落库前归一成 semver（2.0.28）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();
      dto.opencodeVersion = 'opencode v2.0.28';

      await service.register('secret-token', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      // 落库值必须是规范化 semver——调度器按版本串过滤，两端格式不一致会让 worker
      // **静默不可调度**（什么都派不出去、无报错）。
      expect(args.create).toMatchObject({ opencodeVersion: '2.0.28' });
      expect(args.update).toMatchObject({ opencodeVersion: '2.0.28' });
    });

    it('DB 已有管理员配置 maxInstances=10 → 注册上报 5 不覆盖 DB，响应返回 10', async () => {
      prisma.worker.findUnique.mockResolvedValue(
        workerRow({
          capabilities: {
            maxInstances: 10,
            skills: ['coding'],
            tools: ['git'],
          },
        }),
      );
      prisma.worker.upsert.mockImplementation(
        async (args: { create: { capabilities: Record<string, unknown> } }) =>
          workerRow({ capabilities: args.create.capabilities }),
      );
      const dto = registerDto();
      dto.capabilities = {
        maxInstances: 5,
        skills: ['coding'],
        tools: ['git'],
      };

      const result = await service.register('secret-token', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.create.capabilities).toMatchObject({ maxInstances: 10 });
      expect(args.update.capabilities).toMatchObject({ maxInstances: 10 });
      expect(result.maxInstances).toBe(10);
    });

    it('新 worker（无已有记录）→ 采用上报的 maxInstances，响应携带该值', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      prisma.worker.upsert.mockImplementation(
        async (args: { create: { capabilities: Record<string, unknown> } }) =>
          workerRow({ capabilities: args.create.capabilities }),
      );
      const dto = registerDto();
      dto.capabilities = { maxInstances: 7, skills: [], tools: [] };

      const result = await service.register('secret-token', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.create.capabilities).toMatchObject({ maxInstances: 7 });
      expect(result.maxInstances).toBe(7);
    });

    it('重复注册走 upsert update：刷新 tokenHash/能力/负载/心跳，不丢 workerId', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow({ name: null }));
      const dto = registerDto();
      dto.name = undefined;

      const result = await service.register('new-secret', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.update).toMatchObject({
        name: null,
        opencodeVersion: '1.18.14',
        tokenHash: 'hashed-token',
        status: WORKER_STATUS.ONLINE,
      });
      expect(args.create.id).toBe('w_0000000001');
      expect(result.workerId).toBe('w_0000000001');
    });

    it('C2：worker 上报 defaultModelId/models 时落库（capabilities 整块含 models，defaultModelId 独立列）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();
      dto.capabilities = {
        maxInstances: 5,
        skills: [],
        tools: [],
        models: ['opencode-go/deepseek-v4-flash', 'opencode/glm-5.1'],
      };
      dto.defaultModelId = 'opencode-go/deepseek-v4-flash';

      await service.register('secret-token', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.create.capabilities).toEqual({
        maxInstances: 5,
        skills: [],
        tools: [],
        models: ['opencode-go/deepseek-v4-flash', 'opencode/glm-5.1'],
      });
      expect(args.create.defaultModelId).toBe('opencode-go/deepseek-v4-flash');
      expect(args.update.defaultModelId).toBe('opencode-go/deepseek-v4-flash');
    });

    it('C2：worker 未上报 defaultModelId 时不覆盖已有值（旧 worker 重注册不误清 C8/PATCH 配置）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();

      await service.register('secret-token', dto);

      const [args] = prisma.worker.upsert.mock.calls[0];
      expect(args.create.defaultModelId).toBeUndefined();
      expect(args.update.defaultModelId).toBeUndefined();
    });

    it('C3（集成验收）：worker 上报 capabilities.models → syncFromWorkerCapabilities 透传（目录 + availability 落库链路）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();
      dto.capabilities = {
        maxInstances: 5,
        skills: [],
        tools: [],
        models: ['opencode-go/deepseek-v4-flash', 'opencode/glm-5.1'],
      };

      await service.register('secret-token', dto);

      // 注册落库后调用合并入库（workerId + 原始 models 数组透传）
      expect(modelsService.syncFromWorkerCapabilities).toHaveBeenCalledWith(
        'w_0000000001',
        ['opencode-go/deepseek-v4-flash', 'opencode/glm-5.1'],
      );
    });

    it('C3：worker 未上报 models（降级缺省）→ syncFromWorkerCapabilities 仍调用但收到 undefined（保留旧数据）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(modelsService.syncFromWorkerCapabilities).toHaveBeenCalledWith(
        'w_0000000001',
        undefined,
      );
    });

    it('C3：syncFromWorkerCapabilities 抛错不阻断注册（warn 可观测，worker 仍上线）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      modelsService.syncFromWorkerCapabilities.mockRejectedValue(
        new Error('DB down'),
      );
      const dto = registerDto();

      const result = await service.register('secret-token', dto);

      expect(result.workerId).toBe('w_0000000001');
      expect(modelsService.syncFromWorkerCapabilities).toHaveBeenCalled();
    });

    it('models-credential：register 成功后触发 syncLiveModels（重注册即重收敛可见性）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      const dto = registerDto();
      dto.capabilities = {
        maxInstances: 5,
        skills: [],
        tools: [],
        executableModels: ['opencode/big-pickle'],
      };

      await service.register('secret-token', dto);

      expect(modelsService.syncLiveModels).toHaveBeenCalledTimes(1);
    });

    it('models-credential：syncLiveModels 抛错不阻断注册（worker 仍上线）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      modelsService.syncLiveModels.mockRejectedValue(new Error('sync down'));
      const dto = registerDto();

      const result = await service.register('secret-token', dto);

      expect(result.workerId).toBe('w_0000000001');
      expect(modelsService.syncLiveModels).toHaveBeenCalledTimes(1);
    });

    it('C5（R5）：注册成功后回放全部未吊销凭据（decrypt + enqueueCommand）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
        { providerID: 'opencode', credentialRef: 'iv:tag:data2' },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(prisma.modelCredential.findMany).toHaveBeenCalledWith({
        select: { providerID: true, credentialRef: true, revokedAt: true },
      });
      expect(credentialCrypto.decrypt).toHaveBeenCalledWith('iv:tag:data1');
      expect(credentialCrypto.decrypt).toHaveBeenCalledWith('iv:tag:data2');
      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [
              { providerID: 'opencode-go', key: 'sk-raw-token' },
              { providerID: 'opencode', key: 'sk-raw-token' },
            ],
            // C6：回放始终携带 provider 配置全量状态（mock 默认空 = 清空语义）
            providerConfigs: {},
          },
        },
      ]);
    });

    it('C6：回放携带 getLocalProviderConfigs 的 baseUrl + models 配置', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'my-local', credentialRef: 'iv:tag:data1' },
      ]);
      modelsService.getLocalProviderConfigs.mockResolvedValue({
        'my-local': {
          baseUrl: 'http://192.168.10.10:18020/v1',
          models: { 'qwen3.8-27b': {} },
        },
      });
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [{ providerID: 'my-local', key: 'sk-raw-token' }],
            providerConfigs: {
              'my-local': {
                baseUrl: 'http://192.168.10.10:18020/v1',
                models: { 'qwen3.8-27b': {} },
              },
            },
          },
        },
      ]);
    });

    it('v2：回放携带 revokedProviderIDs（worker 重启期间发生的吊销补删 credential store）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        {
          providerID: 'opencode-go',
          credentialRef: 'iv:tag:data1',
          revokedAt: new Date('2026-10-24T12:00:00Z'),
        },
        {
          providerID: 'qwenlocal',
          credentialRef: 'iv:tag:data2',
          revokedAt: null,
        },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [{ providerID: 'qwenlocal', key: 'sk-raw-token' }],
            providerConfigs: {},
            revokedProviderIDs: ['opencode-go'],
          },
        },
      ]);
    });

    it('v2：全部行均已吊销 → 仍下发（providerKeys 为空 + revokedProviderIDs，worker 据此清 store）', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        {
          providerID: 'opencode-go',
          credentialRef: 'iv:tag:data1',
          revokedAt: new Date('2026-10-24T12:00:00Z'),
        },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [],
            providerConfigs: {},
            revokedProviderIDs: ['opencode-go'],
          },
        },
      ]);
      expect(credentialCrypto.decrypt).not.toHaveBeenCalled();
    });

    it('C6：getLocalProviderConfigs 抛错 → 回放降级为仅凭据（不触碰配置），不阻断注册', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      modelsService.getLocalProviderConfigs.mockRejectedValue(
        new Error('db down'),
      );
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [{ providerID: 'opencode-go', key: 'sk-raw-token' }],
          },
        },
      ]);
    });

    it('C5（R5）：无未吊销凭据时注册不产生命令', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([]);
      prisma.teamMember.findMany.mockResolvedValue([]);
      prisma.gitRepoGrant.findMany.mockResolvedValue([]);
      prisma.gitCredential.findMany.mockResolvedValue([]);
      prisma.gitCredential.count.mockResolvedValue(0);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
    });

    it('C5b：首次注册（原不存在）→ 回放未吊销凭据', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(prisma.modelCredential.findMany).toHaveBeenCalled();
      expect(service['pendingCommands'].get('w_0000000001')).toHaveLength(1);
    });

    it('C5b：已在线 worker reRegister（容器重启后 DB 仍 ONLINE）→ 也回放凭据', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(prisma.modelCredential.findMany).toHaveBeenCalled();
      expect(service['pendingCommands'].get('w_0000000001')).toHaveLength(1);
    });

    it('C5b：原 offline worker reRegister（离线恢复上线）→ 回放凭据', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);

      expect(prisma.modelCredential.findMany).toHaveBeenCalled();
      expect(service['pendingCommands'].get('w_0000000001')).toHaveLength(1);
    });

    it('C5b：重复 register（异常重连/容器重启）每次都回放——命令累积由心跳清空，覆盖注入幂等', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      const dto = registerDto();

      await service.register('secret-token', dto);
      await service.register('secret-token', dto);

      // 无条件回放：每次 register 都入队一条 model-credentials（worker 心跳取出即清空，
      // 重复执行是覆盖注入 auth.json，幂等无副作用）
      expect(prisma.modelCredential.findMany).toHaveBeenCalledTimes(2);
      expect(service['pendingCommands'].get('w_0000000001')).toHaveLength(2);
    });

    it('C5（R5）：回放失败（解密抛错）不阻断注册', async () => {
      prisma.worker.upsert.mockResolvedValue(workerRow());
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'bad-ref' },
      ]);
      credentialCrypto.decrypt.mockImplementation(() => {
        throw new Error('decrypt failed');
      });
      const warnSpy = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => {});
      const dto = registerDto();

      await expect(
        service.register('secret-token', dto),
      ).resolves.toMatchObject({
        workerId: 'w_0000000001',
      });
      expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
      warnSpy.mockRestore();
    });
  });

  describe('heartbeat', () => {
    it('心跳自愈：load=0 且 DB 有陈旧 running 会话 → 条件更新为 idle', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      prisma.session.findMany.mockResolvedValue([
        { id: 's_stale_1' },
        { id: 's_stale_2' },
      ]);
      prisma.session.updateMany.mockResolvedValue({ count: 2 });
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.session.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            workerId: 'w_0000000001',
            status: 'running',
            busyState: { not: 'running' },
            OR: expect.any(Array),
          }),
          select: { id: true },
        }),
      );
      expect(prisma.session.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['s_stale_1', 's_stale_2'] },
          status: 'running',
          busyState: { not: 'running' },
        },
        data: { status: 'idle' },
      });
    });

    it('响应携带当前 DB 权威 maxInstances（即使漏收 set-max-instances 也能对齐）', async () => {
      prisma.worker.findUnique.mockResolvedValue(
        workerRow({ capabilities: { maxInstances: 10 } }),
      );
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      const result = await service.heartbeat('w_0000000001', dto);

      expect(result.maxInstances).toBe(10);
    });

    it('心跳自愈：worker 仍有活跃执行(load>0)时不收敛 running 会话', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.session.findMany).not.toHaveBeenCalled();
      expect(prisma.session.updateMany).not.toHaveBeenCalled();
    });

    it('ok 心跳：更新 load + status=online + lastHeartbeatAt，返回 {workerId, status, lastHeartbeatAt}', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 2 },
        health: 'ok',
      };

      const result = await service.heartbeat('w_0000000001', dto);

      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: {
          load: { instances: 2 },
          status: WORKER_STATUS.ONLINE,
          lastHeartbeatAt: expect.any(Date),
        },
      });
      expect(result).toMatchObject({
        workerId: 'w_0000000001',
        status: WORKER_STATUS.ONLINE,
      });
    });

    it('degraded 心跳：status=degraded（存活但降权）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 3 },
        health: 'degraded',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.worker.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: WORKER_STATUS.DEGRADED }),
        }),
      );
    });

    it('T8c：携带 mcpStatus 时透传 applyHeartbeatStatus 存储 MCP 三态', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
        mcpStatus: [
          { serverName: 'gitee-ent', status: 'connected' },
          { serverName: 'test-bad-local', status: 'failed' },
        ],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(mcpServers.applyHeartbeatStatus).toHaveBeenCalledWith(
        dto.mcpStatus,
      );
      expect(prisma.worker.update).toHaveBeenCalled();
    });

    it('T8c：不携带 mcpStatus（旧 worker）不触发状态存储', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(mcpServers.applyHeartbeatStatus).not.toHaveBeenCalled();
    });

    it('T9：携带 mcpStatus 时按 workerId 关联保存（worker 详情接口可查）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
        mcpStatus: [
          { serverName: 'gitee-ent', status: 'connected' },
          { serverName: 'test-bad-local', status: 'failed' },
        ],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(service['workerMcpStatus'].get('w_0000000001')).toEqual(
        dto.mcpStatus,
      );
    });

    it('T9：不携带 mcpStatus 时不写入该 worker 的关联状态（旧 worker 兼容）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(service['workerMcpStatus'].has('w_0000000001')).toBe(false);
    });

    it('插件状态：心跳 upsert 本空间插件状态', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        workspaceId: 'ws_a',
      });
      prisma.worker.update.mockResolvedValue({});
      prisma.plugin.findMany.mockResolvedValue([{ id: 'plg_0000000001' }]);
      prisma.pluginWorkerState.upsert.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        pluginStatus: [
          {
            pluginId: 'plg_0000000001',
            status: 'active',
            installedVersion: '1.2.3',
            updateAvailable: false,
          },
        ],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.plugin.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['plg_0000000001'] }, workspaceId: 'ws_a' },
        select: { id: true },
      });
      expect(prisma.pluginWorkerState.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            pluginId_workerId: {
              pluginId: 'plg_0000000001',
              workerId: 'w_0000000001',
            },
          },
          create: expect.objectContaining({ status: 'active' }),
          update: expect.objectContaining({ status: 'active' }),
        }),
      );
    });

    it('插件状态：跨空间 pluginId 被忽略，不写入状态', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        workspaceId: 'ws_a',
      });
      prisma.worker.update.mockResolvedValue({});
      prisma.plugin.findMany.mockResolvedValue([]);
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        pluginStatus: [{ pluginId: 'plg_other_space', status: 'active' }],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.pluginWorkerState.upsert).not.toHaveBeenCalled();
    });

    it('插件状态：空快照清除该 Worker 的旧状态', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        workspaceId: 'ws_a',
        capabilities: { engine: 'opencode' },
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        pluginStatus: [],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.pluginWorkerState.deleteMany).toHaveBeenCalledWith({
        where: { workerId: 'w_0000000001' },
      });
      expect(prisma.pluginWorkerState.upsert).not.toHaveBeenCalled();
    });

    it('插件状态：恢复 active 时显式清空旧 error/updateAvailable', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        workspaceId: 'ws_a',
        capabilities: { engine: 'opencode' },
      });
      prisma.worker.update.mockResolvedValue({});
      prisma.plugin.findMany.mockResolvedValue([{ id: 'plg_0000000001' }]);
      prisma.pluginWorkerState.upsert.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        pluginStatus: [{ pluginId: 'plg_0000000001', status: 'active' }],
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.pluginWorkerState.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            status: 'active',
            error: null,
            updateAvailable: null,
          }),
        }),
      );
    });

    it('插件状态：dsh Worker 的状态快照被忽略', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_dsh',
        workspaceId: 'ws_a',
        capabilities: { engine: 'dsh' },
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_dsh',
        load: { instances: 0 },
        health: 'ok',
        pluginStatus: [{ pluginId: 'plg_0000000001', status: 'active' }],
      };

      await service.heartbeat('w_dsh', dto);

      expect(prisma.plugin.findMany).not.toHaveBeenCalled();
      expect(prisma.pluginWorkerState.upsert).not.toHaveBeenCalled();
    });

    it('worker 未注册 → 404 WORKER_NOT_FOUND', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_unknown',
        load: { instances: 0 },
        health: 'ok',
      };

      await expect(service.heartbeat('w_unknown', dto)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('F2 M2：token 与注册 tokenHash 不匹配 → 401 WORKER_TOKEN_INVALID，不更新', async () => {
      mockBcryptCompare.mockResolvedValue(false);
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        tokenHash: 'hashed-other-token',
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await expect(
        service.heartbeat('w_0000000001', dto, 'wrong-token'),
      ).rejects.toMatchObject({
        response: { code: 'WORKER_TOKEN_INVALID' },
      });
      expect(mockBcryptCompare).toHaveBeenCalledWith(
        'wrong-token',
        'hashed-other-token',
      );
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('F2 M2：token 与 tokenHash 匹配 → 正常更新心跳', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        tokenHash: 'hashed-token',
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto, 'secret-token');

      expect(mockBcryptCompare).toHaveBeenCalledWith(
        'secret-token',
        'hashed-token',
      );
      expect(prisma.worker.update).toHaveBeenCalled();
    });

    it('T4a：无待执行命令时响应不携带 commands 字段', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      const result = await service.heartbeat('w_0000000001', dto);

      expect(result).toMatchObject({
        workerId: 'w_0000000001',
        status: WORKER_STATUS.ONLINE,
        lastHeartbeatAt: expect.any(String),
      });
      expect(result.commands).toBeUndefined();
    });

    it('T4a：enqueueCommand 后心跳返回 commands，取出即清空（命令一次有效）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      service.enqueueCommand('w_0000000001', {
        type: 'reload-config',
        resourceVersion: 'v2',
      });

      const result = await service.heartbeat('w_0000000001', dto);
      expect(result.commands).toEqual([
        { type: 'reload-config', resourceVersion: 'v2' },
      ]);

      // 取出即清空：第二次心跳不再携带
      const second = await service.heartbeat('w_0000000001', dto);
      expect(second.commands).toBeUndefined();
    });

    it('T4a：多次入队累积为数组，一次心跳全部下发', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      service.enqueueCommand('w_0000000001', {
        type: 'reload-config',
        resourceVersion: 'v1',
      });
      service.enqueueCommand('w_0000000001', {
        type: 'reload-config',
        resourceVersion: 'v2',
      });

      const result = await service.heartbeat('w_0000000001', dto);

      expect(result.commands).toEqual([
        { type: 'reload-config', resourceVersion: 'v1' },
        { type: 'reload-config', resourceVersion: 'v2' },
      ]);
    });

    it('T4a：不同 worker 的命令互不串扰', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      service.enqueueCommand('w_0000000002', {
        type: 'reload-config',
        resourceVersion: 'v9',
      });

      const result = await service.heartbeat('w_0000000001', dto);

      expect(result.commands).toBeUndefined();
      expect(service['pendingCommands'].get('w_0000000002')).toHaveLength(1);
    });

    it('C5（R5）：worker 从 offline 恢复上线 → 回放未吊销凭据（离线期间保存的凭据补发）', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        tokenHash: 'hashed-token',
        status: WORKER_STATUS.OFFLINE,
      });
      prisma.worker.update.mockResolvedValue({});
      prisma.modelCredential.findMany.mockResolvedValue([
        { providerID: 'opencode-go', credentialRef: 'iv:tag:data1' },
      ]);
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      const result = await service.heartbeat('w_0000000001', dto);

      expect(prisma.modelCredential.findMany).toHaveBeenCalledWith({
        select: { providerID: true, credentialRef: true, revokedAt: true },
      });
      // 回放命令经本次心跳响应携带（取出即清空，一次有效）
      expect(result.commands).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: {
            providerKeys: [{ providerID: 'opencode-go', key: 'sk-raw-token' }],
            providerConfigs: {},
          },
        },
        {
          type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
          resourceVersion: expect.any(String),
        },
      ]);
    });

    it('C5（R5）：一直 online 的心跳不重复回放（避免每 10s 重启 serve）', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        tokenHash: 'hashed-token',
        status: WORKER_STATUS.ONLINE,
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };

      await service.heartbeat('w_0000000001', dto);

      expect(prisma.modelCredential.findMany).not.toHaveBeenCalled();
    });
  });

  describe('broadcastCommand（F1 MAJOR：资源变更广播 reload-config）', () => {
    const command = { type: 'reload-config' as const, resourceVersion: 'v3' };

    it('对全部在线 worker 逐个入队，返回广播数', async () => {
      prisma.worker.findMany.mockResolvedValue([
        { id: 'w_0000000001' },
        { id: 'w_0000000002' },
      ]);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.broadcastCommand(command);

      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: { status: { not: WORKER_STATUS.OFFLINE } },
        select: { id: true },
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith('w_0000000001', command);
      expect(spy).toHaveBeenCalledWith('w_0000000002', command);
      expect(n).toBe(2);
    });

    it('无在线 worker 时静默返回 0 不报错', async () => {
      prisma.worker.findMany.mockResolvedValue([]);

      const n = await service.broadcastCommand(command);

      expect(n).toBe(0);
      expect(service['pendingCommands'].size).toBe(0);
    });
  });

  describe('dispatchModelCredentials（C5 凭据下发：定向/全量唯一化分发）', () => {
    const providerKeys = [{ providerID: 'opencode-go', key: 'sk-raw-token' }];

    it('targetWorkerIds 非空 → 定向：enqueueCommand 逐个精确下发，返回目标数', async () => {
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchModelCredentials(providerKeys, [
        'w_0000000001',
        'w_0000000002',
      ]);

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'model-credentials',
        resourceVersion: 'model-credentials',
        payload: {
          providerKeys,
          targetWorkerIds: ['w_0000000001', 'w_0000000002'],
        },
      });
      expect(spy).toHaveBeenCalledWith('w_0000000002', expect.any(Object));
      expect(n).toBe(2);
    });

    it('targetWorkerIds 为空数组 → 全量：broadcastCommand 原样广播（不改签名）', async () => {
      const broadcastSpy = jest
        .spyOn(service, 'broadcastCommand')
        .mockResolvedValue(3);

      const n = await service.dispatchModelCredentials(providerKeys, []);

      expect(broadcastSpy).toHaveBeenCalledWith({
        type: 'model-credentials',
        resourceVersion: 'model-credentials',
        payload: { providerKeys },
      });
      expect(n).toBe(3);
    });

    it('targetWorkerIds 缺省（undefined）→ 全量广播', async () => {
      const broadcastSpy = jest
        .spyOn(service, 'broadcastCommand')
        .mockResolvedValue(5);

      const n = await service.dispatchModelCredentials(providerKeys);

      expect(n).toBe(5);
    });

    it('全量下发后心跳携带 model-credentials 命令且取出即清空（一次性）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});

      await service.dispatchModelCredentials(providerKeys);

      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };
      const result = await service.heartbeat('w_0000000001', dto);
      expect(result.commands).toEqual([
        {
          type: 'model-credentials',
          resourceVersion: 'model-credentials',
          payload: { providerKeys },
        },
      ]);

      const second = await service.heartbeat('w_0000000001', dto);
      expect(second.commands).toBeUndefined();
    });

    it('C6：providerConfigs 携带 → payload 透传（空对象 = 清空语义，非省略）', async () => {
      const providerConfigs = {
        'my-local': {
          baseUrl: 'http://192.168.10.10:18020/v1',
          models: { 'qwen3.8-27b': {} },
        },
      };
      const spy = jest.spyOn(service, 'broadcastCommand').mockResolvedValue(2);

      await service.dispatchModelCredentials(
        providerKeys,
        undefined,
        providerConfigs,
      );
      expect(spy).toHaveBeenCalledWith({
        type: 'model-credentials',
        resourceVersion: 'model-credentials',
        payload: { providerKeys, providerConfigs },
      });
    });

    it('C6：providerConfigs=空对象（显式清空）→ payload 保留 {}（区别于 undefined 省略）', async () => {
      const spy = jest.spyOn(service, 'broadcastCommand').mockResolvedValue(1);

      await service.dispatchModelCredentials(providerKeys, [], {});

      expect(spy).toHaveBeenCalledWith({
        type: 'model-credentials',
        resourceVersion: 'model-credentials',
        payload: { providerKeys, providerConfigs: {} },
      });
    });
  });

  describe('dispatchGitCredentials（git 凭证按静态授权全量下发，不过滤任务状态）', () => {
    const seedTwoRepos = () => {
      prisma.gitRepoGrant.findMany.mockResolvedValue([
        { repoId: 'r_0000000001', agentId: 'a_dev', permission: 'read' },
        { repoId: 'r_0000000002', agentId: 'a_tester', permission: 'write' },
      ]);
      prisma.gitRepo.findMany.mockResolvedValue([
        {
          id: 'r_0000000001',
          repoUrl: 'git@gitee.com:xishuhq/repo-a',
          credentialId: 'c_0000000001',
        },
        {
          id: 'r_0000000002',
          repoUrl: 'git@gitee.com:xishuhq/repo-b',
          credentialId: 'c_0000000002',
        },
      ]);
      prisma.gitRepo.count.mockResolvedValue(2);
      prisma.gitCredential.findMany.mockResolvedValue([
        {
          id: 'c_0000000001',
          authType: 'ssh_key',
          credentialRef: 'enc-a',
          fingerprint: 'fp-a',
        },
        {
          id: 'c_0000000002',
          authType: 'https_token',
          credentialRef: 'enc-b',
          fingerprint: 'fp-b',
        },
      ]);
    };

    it('全量：在线 worker 逐个入队，下发全部已授权仓库凭证，查库 orderBy repoUrl', async () => {
      prisma.worker.findMany.mockResolvedValue([
        { id: 'w_0000000001' },
        { id: 'w_0000000002' },
      ]);
      seedTwoRepos();
      credentialCrypto.decrypt
        .mockReturnValueOnce('key-a')
        .mockReturnValueOnce('key-b');
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      expect(prisma.gitRepoGrant.findMany).toHaveBeenCalledWith({
        where: { revokedAt: null },
        select: { repoId: true, permission: true },
      });
      expect(prisma.gitRepo.findMany).toHaveBeenCalledWith({
        where: { revokedAt: null },
        orderBy: [{ repoUrl: 'asc' }],
        select: { repoUrl: true, credentialId: true },
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'git-credentials',
        resourceVersion: 'git-credentials',
        payload: {
          credentials: [
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-a',
              authType: 'ssh_key',
              key: 'key-a',
              fingerprint: 'fp-a',
              permission: 'read',
            },
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-b',
              authType: 'https_token',
              key: 'key-b',
              fingerprint: 'fp-b',
              permission: 'write',
            },
          ],
        },
      });
      expect(n).toBe(2);
    });

    it('定向：targetWorkerIds 逐个精确下发，payload 带 targetWorkerIds', async () => {
      prisma.gitRepoGrant.findMany.mockResolvedValue([
        { repoId: 'r_0000000001', agentId: 'a_tester', permission: 'read' },
      ]);
      prisma.gitRepo.findMany.mockResolvedValue([
        {
          id: 'r_0000000001',
          repoUrl: 'git@gitee.com:xishuhq/repo-a',
          credentialId: 'c_0000000001',
        },
      ]);
      prisma.gitRepo.count.mockResolvedValue(1);
      prisma.gitCredential.findMany.mockResolvedValue([
        {
          id: 'c_0000000001',
          authType: 'ssh_key',
          credentialRef: 'enc-a',
          fingerprint: 'fp-a',
        },
      ]);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials(['w_0000000001']);

      expect(prisma.worker.findMany).not.toHaveBeenCalled();
      expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'git-credentials',
        resourceVersion: 'git-credentials',
        payload: {
          credentials: [
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-a',
              authType: 'ssh_key',
              key: 'sk-raw-token',
              fingerprint: 'fp-a',
              permission: 'read',
            },
          ],
          targetWorkerIds: ['w_0000000001'],
        },
      });
      expect(n).toBe(1);
    });

    it('团队无当前任务 → 仍下发全量授权集（静态授权不依赖任务状态）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      seedTwoRepos();
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'git-credentials',
        resourceVersion: 'git-credentials',
        payload: {
          credentials: [
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-a',
              authType: 'ssh_key',
              key: 'sk-raw-token',
              fingerprint: 'fp-a',
              permission: 'read',
            },
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-b',
              authType: 'https_token',
              key: 'sk-raw-token',
              fingerprint: 'fp-b',
              permission: 'write',
            },
          ],
        },
      });
      expect(n).toBe(1);
    });

    it('任务完成/归档后 → 仍下发全量授权集（终态任务不影响静态授权）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      seedTwoRepos();
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(prisma.teamMember.findMany).not.toHaveBeenCalled();
      expect(credentialCrypto.decrypt).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith(
        'w_0000000001',
        expect.objectContaining({
          type: 'git-credentials',
          payload: expect.objectContaining({
            credentials: expect.arrayContaining([
              expect.objectContaining({
                repoUrl: 'git@gitee.com:xishuhq/repo-a',
              }),
              expect.objectContaining({
                repoUrl: 'git@gitee.com:xishuhq/repo-b',
              }),
            ]),
          }),
        }),
      );
      expect(n).toBe(1);
    });

    it('同一仓库多 agent 授权 → 取最高权限 write', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      prisma.gitRepoGrant.findMany.mockResolvedValue([
        { repoId: 'r_0000000001', agentId: 'a_dev', permission: 'read' },
        { repoId: 'r_0000000001', agentId: 'a_tester', permission: 'write' },
      ]);
      prisma.gitRepo.findMany.mockResolvedValue([
        {
          id: 'r_0000000001',
          repoUrl: 'git@gitee.com:xishuhq/repo-a',
          credentialId: 'c_0000000001',
        },
      ]);
      prisma.gitRepo.count.mockResolvedValue(1);
      prisma.gitCredential.findMany.mockResolvedValue([
        {
          id: 'c_0000000001',
          authType: 'ssh_key',
          credentialRef: 'enc-a',
          fingerprint: 'fp-a',
        },
      ]);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'git-credentials',
        resourceVersion: 'git-credentials',
        payload: {
          credentials: [
            {
              repoUrl: 'git@gitee.com:xishuhq/repo-a',
              authType: 'ssh_key',
              key: 'sk-raw-token',
              fingerprint: 'fp-a',
              permission: 'write',
            },
          ],
        },
      });
      expect(n).toBe(1);
    });

    it('仓库存在但零未吊销授权 → credentials=[] 仍下发（清 worker 侧条目）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      prisma.gitRepoGrant.findMany.mockResolvedValue([]);
      prisma.gitRepo.count.mockResolvedValue(1);
      prisma.gitRepo.findMany.mockResolvedValue([
        {
          repoUrl: 'git@gitee.com:xishuhq/repo-a',
          credentialId: 'c_0000000001',
        },
      ]);
      prisma.gitCredential.findMany.mockResolvedValue([
        {
          id: 'c_0000000001',
          authType: 'ssh_key',
          credentialRef: 'enc-a',
          fingerprint: 'fp-a',
        },
      ]);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(credentialCrypto.decrypt).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith('w_0000000001', {
        type: 'git-credentials',
        resourceVersion: 'git-credentials',
        payload: { credentials: [] },
      });
      expect(n).toBe(1);
    });

    it('从未配置任何 git 仓库 → 不下发命令（对齐模型凭据跳过语义）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      prisma.gitRepoGrant.findMany.mockResolvedValue([
        { repoId: 'r_0000000001', agentId: 'a_tester', permission: 'read' },
      ]);
      prisma.gitRepo.count.mockResolvedValue(0);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(n).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    });

    it('无在线 worker（全量）→ 返回 0，不入队', async () => {
      prisma.worker.findMany.mockResolvedValue([]);
      const spy = jest.spyOn(service, 'enqueueCommand');

      const n = await service.dispatchGitCredentials();

      expect(n).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('replayGitCredentials（注册/offline→online 回放，复用 dispatch 静态授权）', () => {
    const seedSingleRepo = () => {
      prisma.gitRepoGrant.findMany.mockResolvedValue([
        { repoId: 'r_0000000001', agentId: 'a_tester', permission: 'read' },
      ]);
      prisma.gitRepo.findMany.mockResolvedValue([
        {
          id: 'r_0000000001',
          repoUrl: 'git@gitee.com:xishuhq/repo-a',
          credentialId: 'c_0000000001',
        },
      ]);
      prisma.gitRepo.count.mockResolvedValue(1);
      prisma.gitCredential.findMany.mockResolvedValue([
        {
          id: 'c_0000000001',
          authType: 'ssh_key',
          credentialRef: 'enc-a',
          fingerprint: 'fp-a',
        },
      ]);
    };

    it('定向调用 dispatchGitCredentials([workerId])，解密失败 warn 不阻断', async () => {
      seedSingleRepo();
      credentialCrypto.decrypt.mockImplementation(() => {
        throw new Error('bad ciphertext');
      });

      await expect(
        service.replayGitCredentials('w_0000000001'),
      ).resolves.toBeUndefined();

      // 命令未入队（解密失败在打包阶段抛出，warn 捕获）
      expect(service['pendingCommands'].size).toBe(0);
    });

    it('正常回放：凭证入队，payload 含 targetWorkerIds（定向单 worker 语义）', async () => {
      seedSingleRepo();
      const spy = jest.spyOn(service, 'enqueueCommand');

      await service.replayGitCredentials('w_0000000001');

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        'w_0000000001',
        expect.objectContaining({
          type: 'git-credentials',
          payload: {
            credentials: [
              {
                repoUrl: 'git@gitee.com:xishuhq/repo-a',
                authType: 'ssh_key',
                key: 'sk-raw-token',
                fingerprint: 'fp-a',
                permission: 'read',
              },
            ],
            targetWorkerIds: ['w_0000000001'],
          },
        }),
      );
    });
  });

  describe('HealthChecker', () => {
    it('仅更新过期行：where status != offline AND (lastHeartbeatAt IS NULL OR < now-30s)', async () => {
      prisma.worker.findMany.mockResolvedValue([
        { id: 'w_0000000001' },
        { id: 'w_0000000002' },
      ]);
      prisma.worker.updateMany.mockResolvedValue({ count: 2 });

      const count = await service.markStaleWorkersOffline();

      expect(count).toBe(2);
      // T9：先查过期 worker 列表（findMany 同 where 语义）
      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          status: { not: WORKER_STATUS.OFFLINE },
        }),
        select: { id: true },
      });
      const [args] = prisma.worker.updateMany.mock.calls[0];
      expect(args.where.status).toEqual({ not: WORKER_STATUS.OFFLINE });
      expect(args.where.OR[0]).toEqual({ lastHeartbeatAt: null });
      // 截断时间必须是 now-30s 之前：对 lt 阈值做范围校验（允许毫秒级抖动）
      const cutoff = (args.where.OR[1].lastHeartbeatAt as { lt: Date }).lt;
      expect(cutoff.getTime()).toBeLessThanOrEqual(
        Date.now() - WORKER_OFFLINE_TIMEOUT_MS + 100,
      );
      expect(cutoff.getTime()).toBeGreaterThan(
        Date.now() - WORKER_OFFLINE_TIMEOUT_MS - 1000,
      );
      expect(args.data).toEqual({ status: WORKER_STATUS.OFFLINE });
    });

    it('T9：无过期 worker 时不触发 updateMany，直接返回 0', async () => {
      prisma.worker.findMany.mockResolvedValue([]);

      const count = await service.markStaleWorkersOffline();

      expect(count).toBe(0);
      expect(prisma.worker.updateMany).not.toHaveBeenCalled();
    });

    it('T9：标记 offline 时同步清理该 worker 的 mcpStatus 内存态', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      prisma.worker.updateMany.mockResolvedValue({ count: 1 });
      service['workerMcpStatus'].set('w_0000000001', [
        { serverName: 'gitee-ent', status: 'connected' },
      ]);

      const count = await service.markStaleWorkersOffline();

      expect(count).toBe(1);
      expect(service['workerMcpStatus'].has('w_0000000001')).toBe(false);
    });

    it('onModuleInit 先等 30s 宽限再启动自愈扫描与健康检查定时器（onModuleDestroy 清理）', async () => {
      jest.useFakeTimers();
      const spy = jest
        .spyOn(service, 'markStaleWorkersOffline')
        .mockResolvedValue(0);
      try {
        await service.onModuleInit();
        // 启动瞬间不扫描：server 重启窗口内仍在线 worker 不能被误标 offline→恢复 →
        // 触发 reload-config（旧 worker 会重启 serve 打断在途会话）
        expect(spy).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(WORKER_OFFLINE_TIMEOUT_MS);
        expect(spy).toHaveBeenCalledTimes(1);

        service.onModuleDestroy();
      } finally {
        jest.useRealTimers();
        spy.mockRestore();
      }
    });
  });

  describe('assignWorker（Scheduler）', () => {
    it('同状态内按剩余容量降序：负载最少（instances 最小）优先', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_busy', load: { instances: 4 } }),
        workerRow({ id: 'w_idle', load: { instances: 1 } }),
        workerRow({ id: 'w_mid', load: { instances: 3 } }),
      ]);

      const workerId = await service.assignWorker();

      expect(workerId).toBe('w_idle');
    });

    it('按 opencodeVersion 能力匹配：版本不符的 worker 被排除', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_v1', opencodeVersion: '1.17.0' }),
        workerRow({ id: 'w_v2', opencodeVersion: '1.18.14' }),
      ]);

      const workerId = await service.assignWorker({
        opencodeVersion: '1.18.14',
      });

      expect(workerId).toBe('w_v2');
    });

    it('T18：worker 上报规范化 semver（2.0.28）→ 被版本闸门匹配（否则静默不可调度）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_v1', opencodeVersion: '1.19.3' }),
        workerRow({ id: 'w_v2', opencodeVersion: '2.0.28' }),
      ]);

      const workerId = await service.assignWorker({
        opencodeVersion: '2.0.28',
      });

      expect(workerId).toBe('w_v2');
    });

    it('T18：需求侧写成原始串（opencode v2.0.28）→ 归一后仍匹配上报 2.0.28 的 worker', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_v1', opencodeVersion: '1.19.3' }),
        workerRow({ id: 'w_v2', opencodeVersion: '2.0.28' }),
      ]);

      const workerId = await service.assignWorker({
        opencodeVersion: 'opencode v2.0.28',
      });

      expect(workerId).toBe('w_v2');
    });

    it('T18：混跑期 v1 worker 不被 v2 需求选中（归一后仍按语义比较）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_v1', opencodeVersion: '1.19.3' }),
        workerRow({ id: 'w_v2', opencodeVersion: '2.0.28' }),
      ]);

      const workerId = await service.assignWorker({
        opencodeVersion: '1.19.3',
      });

      expect(workerId).toBe('w_v1');
    });

    it('degraded worker 降权：有 online 可用时优先 online，即便 online 负载更高', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_online', load: { instances: 3 } }),
        workerRow({
          id: 'w_degraded',
          status: WORKER_STATUS.DEGRADED,
          load: { instances: 0 },
        }),
      ]);

      const workerId = await service.assignWorker();

      expect(workerId).toBe('w_online');
    });

    it('剩余容量不足需求的 worker 被排除', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_full', load: { instances: 5 } }),
        workerRow({ id: 'w_spare', load: { instances: 3 } }),
      ]);

      // maxInstances=5，需要 3 个槽位：w_spare 容量=2 < 3 被排除，w_full 容量=0 < 3 被排除
      const workerId = await service.assignWorker({ instances: 3 });

      expect(workerId).toBeNull();
    });

    it('load 缺省按 0 处理（null load 仍可被调度）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_noload', load: null }),
      ]);

      const workerId = await service.assignWorker();

      expect(workerId).toBe('w_noload');
    });

    it('无可用 worker → null（D3：调用方报错，不降级 mock）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ status: WORKER_STATUS.OFFLINE }),
      ]);

      const workerId = await service.assignWorker();

      expect(workerId).toBeNull();
    });

    it('C7 按模型过滤：availability 关联模型 providerID/modelID 匹配 → 选中，不符模型被排除', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({
          id: 'w_match',
          modelAvailabilities: [
            {
              modelId: 'md_0000000010',
              model: {
                enabled: true,
                providerID: 'opencode',
                modelID: 'deepseek-v4-pro',
              },
            },
          ],
        }),
        workerRow({
          id: 'w_nomatch',
          modelAvailabilities: [
            {
              modelId: 'md_0000000011',
              model: {
                enabled: true,
                providerID: 'opencode',
                modelID: 'glm-5.1',
              },
            },
          ],
        }),
      ]);

      const workerId = await service.assignWorker({
        modelId: 'opencode/deepseek-v4-pro',
      });

      expect(workerId).toBe('w_match');
      // include 须带回 model.providerID/modelID（过滤按 provider/model 拼接，md_ 主键不可比对）
      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: { status: { not: WORKER_STATUS.OFFLINE } },
        include: {
          modelAvailabilities: {
            include: {
              model: {
                select: { enabled: true, providerID: true, modelID: true },
              },
            },
          },
        },
      });
    });

    it('C7 按模型过滤：availability 不含该模型（provider/model 不匹配）→ 排除（返回 null）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({
          id: 'w_glm',
          modelAvailabilities: [
            {
              modelId: 'md_0000000011',
              model: {
                enabled: true,
                providerID: 'opencode',
                modelID: 'glm-5.1',
              },
            },
          ],
        }),
      ]);

      const workerId = await service.assignWorker({
        modelId: 'opencode/deepseek-v4-pro',
      });

      expect(workerId).toBeNull();
    });

    it('C7 按模型过滤：availability 关联模型匹配但 enabled=false → 排除', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({
          id: 'w_disabled',
          modelAvailabilities: [
            {
              modelId: 'md_0000000010',
              model: {
                enabled: false,
                providerID: 'opencode',
                modelID: 'deepseek-v4-pro',
              },
            },
          ],
        }),
      ]);

      const workerId = await service.assignWorker({
        modelId: 'opencode/deepseek-v4-pro',
      });

      expect(workerId).toBeNull();
    });

    it('C7 按模型过滤：从未上报（availability 无行）→ 降级不受过滤约束', async () => {
      prisma.worker.findMany.mockResolvedValue([workerRow({ id: 'w_legacy' })]);

      const workerId = await service.assignWorker({
        modelId: 'opencode/deepseek-v4-pro',
      });

      expect(workerId).toBe('w_legacy');
    });

    it('C7 按模型过滤：worker.defaultModelId === modelId → 通过（即便 availability 不符）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({
          id: 'w_default',
          defaultModelId: 'opencode/deepseek-v4-pro',
          modelAvailabilities: [
            {
              modelId: 'md_0000000011',
              model: {
                enabled: true,
                providerID: 'opencode',
                modelID: 'glm-5.1',
              },
            },
          ],
        }),
      ]);

      const workerId = await service.assignWorker({
        modelId: 'opencode/deepseek-v4-pro',
      });

      expect(workerId).toBe('w_default');
    });

    it('C7 按模型过滤：modelId 未指定 → 不过滤（回归现状，availability 无关）', async () => {
      prisma.worker.findMany.mockResolvedValue([workerRow({ id: 'w_none' })]);

      const workerId = await service.assignWorker();

      expect(workerId).toBe('w_none');
    });
  });

  describe('列表/详情', () => {
    /** 摘要查询（$queryRawUnsafe）返回的一行：capabilities 已拆为 3 个 JSON 摘要列。 */
    const summaryRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'w_0000000001',
      name: 'worker-1',
      opencodeVersion: '1.18.14',
      load: { instances: 1 },
      status: WORKER_STATUS.ONLINE,
      lastHeartbeatAt: new Date('2026-08-08T00:00:00Z'),
      registeredAt: new Date('2026-08-08T00:00:00Z'),
      defaultModelId: null,
      maxInstances: 5,
      skills: JSON.stringify(['coding']),
      tools: JSON.stringify(['git']),
      ...overrides,
    });

    it('findAll 返回列表且剔除 tokenHash', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([summaryRow()]);

      const rows = await service.findAll();

      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('tokenHash');
      expect(rows[0]).toMatchObject({
        id: 'w_0000000001',
        status: WORKER_STATUS.ONLINE,
        capabilities: { maxInstances: 5 },
      });
    });

    it('M2：findAll 在有租户上下文时按空间过滤（本空间 + 系统共享节点）', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([]);
      await runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.findAll(),
      );
      const calls = prisma.$queryRawUnsafe.mock.calls;
      expect(calls).toHaveLength(1);
      expect(String(calls[0][0])).toContain('WHERE workspace_id IN (?, ?)');
      expect(calls[0].slice(1)).toEqual(['ws_a', 'ws_system']);
    });

    it('M2：findAll 无上下文（内部/启动期）保持全量语义', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([]);
      await service.findAll();
      const calls = prisma.$queryRawUnsafe.mock.calls;
      expect(calls).toHaveLength(1);
      expect(String(calls[0][0])).not.toContain('WHERE workspace_id');
    });

    it('findAll 在 SQL 侧只取 capabilities 摘要（不 select 整列，避免 filesort OOM）', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([summaryRow()]);

      await service.findAll();

      const sql = prisma.$queryRawUnsafe.mock.calls[0][0] as string;
      // 关键：取摘要标量而非 capabilities 整列
      expect(sql).toContain("JSON_EXTRACT(capabilities, '$.maxInstances')");
      expect(sql).toContain("JSON_EXTRACT(capabilities, '$.skills')");
      expect(sql).toContain("JSON_EXTRACT(capabilities, '$.tools')");
      // 不整列读取大 JSON（OOM 根因）：capabilities 只能作为 JSON_EXTRACT 的入参出现，
      // 不能作为独立投影列（`... , capabilities, ...`）
      expect(sql).not.toMatch(/(^|,)\s*capabilities\s*(,|\s+FROM)/im);
      // 必须先物化窄行再排序：内层主键序索引扫（无 filesort）+ LIMIT 护栏，外层再排序。
      // 缺了这层，MySQL 仍按大表行宽估算 filesort → 1038（实测复现）。
      expect(sql).toMatch(/ORDER BY id\s+LIMIT 1000000/i);
      expect(sql).toMatch(/\)\s*AS t\s+ORDER BY t\.registeredAt DESC/i);
      expect(prisma.worker.findMany).not.toHaveBeenCalled();
    });

    it('findAll 摘要列还原为 capabilities（skills/tools 数组 + maxInstances 数值）', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([
        summaryRow({
          maxInstances: 5,
          skills: JSON.stringify(['prototype-designer']),
          tools: JSON.stringify(['git_clone', 'browser']),
        }),
      ]);

      const rows = await service.findAll();

      expect(rows[0].capabilities).toEqual({
        maxInstances: 5,
        skills: ['prototype-designer'],
        tools: ['git_clone', 'browser'],
      });
      // 列表接口不返回 models 大数组（详情接口才有）
      expect(rows[0].capabilities).not.toHaveProperty('models');
    });

    it('findAll 容错：驱动已解析数组 / 缺列 / 空 capabilities 均归一化', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([
        // 驱动直接回数组（已解析）
        summaryRow({ id: 'w_arr', skills: ['a', 'b'], tools: [] }),
        // 缺列（老引擎/降级）→ 0 与空数组，不得抛错
        summaryRow({
          id: 'w_missing',
          maxInstances: null,
          skills: null,
          tools: null,
        }),
      ]);

      const rows = await service.findAll();

      expect(rows[0].capabilities).toEqual({
        maxInstances: 5,
        skills: ['a', 'b'],
        tools: [],
      });
      expect(rows[1].capabilities).toEqual({
        maxInstances: 0,
        skills: [],
        tools: [],
      });
    });

    it('findAll 容错：load 为未解析字符串时归一化为对象', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([
        summaryRow({ load: JSON.stringify({ instances: 3 }) }),
      ]);

      const rows = await service.findAll();

      expect(rows[0].load).toEqual({ instances: 3 });
    });

    it('findAll 降级：摘要查询失败（如 SQLite 无 JSON_EXTRACT）→ 回退 findMany，不 500', async () => {
      prisma.$queryRawUnsafe.mockRejectedValue(
        new Error('no such function: JSON_EXTRACT'),
      );
      prisma.worker.findMany.mockResolvedValue([workerRow()]);

      const rows = await service.findAll();

      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        select: {
          id: true,
          workspaceId: true,
          name: true,
          opencodeVersion: true,
          load: true,
          status: true,
          lastHeartbeatAt: true,
          registeredAt: true,
          defaultModelId: true,
          // Todo 3：自更新状态三列走同一窄投影（降级路径也得让 UI 拿到它们）
          codeVersion: true,
          updateState: true,
          rolledBack: true,
        },
        orderBy: { registeredAt: 'desc' },
      });
      // 降级路径同样不得把 255KB 大 JSON 拽进投影（1038 的根因）
      expect(
        (
          prisma.worker.findMany.mock.calls[0][0].select as Record<
            string,
            boolean
          >
        ).capabilities,
      ).toBeUndefined();
      // 降级路径不返回 capabilities（卡片计数显示 0，与 b000ac6 后行为一致）
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty('tokenHash');
    });

    it('C8：toWorkerView 透出 defaultModelId（findAll/详情均含；null=未配置）', async () => {
      prisma.$queryRawUnsafe.mockResolvedValue([
        summaryRow({ defaultModelId: 'opencode-go/deepseek-v4-flash' }),
      ]);
      prisma.worker.findUnique.mockResolvedValue(workerRow());

      const rows = await service.findAll();
      expect(rows[0].defaultModelId).toBe('opencode-go/deepseek-v4-flash');

      const view = await service.findOne('w_0000000001');
      expect(view.defaultModelId).toBeNull();
    });

    it('findOne 返回视图（含 lastHeartbeatAt/load/capabilities/opencodeVersion）', async () => {
      prisma.worker.findUnique.mockResolvedValue(workerRow());

      const view = await service.findOne('w_0000000001');

      expect(view).toMatchObject({
        id: 'w_0000000001',
        opencodeVersion: '1.18.14',
        capabilities: { maxInstances: 5 },
        load: { instances: 1 },
        status: WORKER_STATUS.ONLINE,
        lastHeartbeatAt: expect.any(Date),
      });
      expect(view).not.toHaveProperty('tokenHash');
    });

    it('findOne 不存在 → 404 WORKER_NOT_FOUND', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(service.findOne('w_unknown')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('T9：findOne 详情返回该 worker 最近上报的 mcpStatus（关联内存态）', async () => {
      prisma.worker.findUnique.mockResolvedValue(workerRow());
      service['workerMcpStatus'].set('w_0000000001', [
        { serverName: 'gitee-ent', status: 'connected' },
        { serverName: 'test-bad-local', status: 'failed' },
      ]);

      const view = await service.findOne('w_0000000001');

      expect(view.mcpStatus).toEqual([
        { serverName: 'gitee-ent', status: 'connected' },
        { serverName: 'test-bad-local', status: 'failed' },
      ]);
    });

    it('T9：未上报 mcpStatus 的 worker 详情返回空数组', async () => {
      prisma.worker.findUnique.mockResolvedValue(workerRow());

      const view = await service.findOne('w_0000000001');

      expect(view.mcpStatus).toEqual([]);
    });

    it('T9：findAll 列表同样合并每个 worker 的 mcpStatus', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({ id: 'w_0000000001' }),
        workerRow({ id: 'w_0000000002' }),
      ]);
      service['workerMcpStatus'].set('w_0000000002', [
        { serverName: 'gitee-ent', status: 'needs_auth' },
      ]);

      const rows = await service.findAll();

      expect(rows[0].mcpStatus).toEqual([]);
      expect(rows[1].mcpStatus).toEqual([
        { serverName: 'gitee-ent', status: 'needs_auth' },
      ]);
    });
  });

  describe('updateDefaultModel（C8 PATCH /workers/:id）', () => {
    it('defaultModelId 在目录（enabled）→ 校验通过后落库，返回视图含新值', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue(
        workerRow({ defaultModelId: 'opencode-go/deepseek-v4-flash' }),
      );

      const view = await service.updateDefaultModel('w_0000000001', {
        defaultModelId: 'opencode-go/deepseek-v4-flash',
      });

      expect(modelsService.findCatalogByRef).toHaveBeenCalledWith(
        'opencode-go/deepseek-v4-flash',
      );
      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: { defaultModelId: 'opencode-go/deepseek-v4-flash' },
      });
      expect(view.defaultModelId).toBe('opencode-go/deepseek-v4-flash');
    });

    it('defaultModelId 不在目录 → 400 MODEL_NOT_FOUND，不落库', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      modelsService.findCatalogByRef.mockResolvedValue(null);

      await expect(
        service.updateDefaultModel('w_0000000001', {
          defaultModelId: 'opencode/unknown-model',
        }),
      ).rejects.toMatchObject({
        response: { code: 'MODEL_NOT_FOUND' },
      });
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('defaultModelId 在目录但 enabled=false → 400 MODEL_NOT_FOUND（停用模型不可设为默认）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      modelsService.findCatalogByRef.mockResolvedValue({
        id: 'md_0000000001',
        providerID: 'opencode-go',
        modelID: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        enabled: false,
      });

      await expect(
        service.updateDefaultModel('w_0000000001', {
          defaultModelId: 'opencode-go/deepseek-v4-flash',
        }),
      ).rejects.toMatchObject({
        response: { code: 'MODEL_NOT_FOUND' },
      });
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('null=清除默认模型（跳过目录校验，落库 null）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue(workerRow());

      const view = await service.updateDefaultModel('w_0000000001', {
        defaultModelId: null,
      });

      expect(modelsService.findCatalogByRef).not.toHaveBeenCalled();
      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: { defaultModelId: null },
      });
      expect(view.defaultModelId).toBeNull();
    });

    it('defaultModelId 缺省（undefined）→ 幂等跳过不更新', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue(
        workerRow({ defaultModelId: 'opencode-go/deepseek-v4-flash' }),
      );

      const view = await service.updateDefaultModel('w_0000000001', {});

      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: {},
      });
      expect(view.defaultModelId).toBe('opencode-go/deepseek-v4-flash');
    });

    it('worker 不存在 → 404 WORKER_NOT_FOUND，不校验目录', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(
        service.updateDefaultModel('w_unknown', {
          defaultModelId: 'opencode-go/deepseek-v4-flash',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(modelsService.findCatalogByRef).not.toHaveBeenCalled();
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('maxInstances 提供 → 合并进 capabilities.maxInstances（保留其余键）并下发一条 set-max-instances 命令', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        capabilities: { maxInstances: 2, skills: ['coding'], tools: ['git'] },
      });
      prisma.worker.update.mockResolvedValue(
        workerRow({
          capabilities: { maxInstances: 8, skills: ['coding'], tools: ['git'] },
        }),
      );

      const view = await service.updateDefaultModel('w_0000000001', {
        maxInstances: 8,
      });

      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: {
          capabilities: { maxInstances: 8, skills: ['coding'], tools: ['git'] },
        },
      });
      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'set-max-instances',
          resourceVersion: 'set-max-instances',
          payload: { maxInstances: 8 },
        },
      ]);
      expect(view.capabilities).toEqual({
        maxInstances: 8,
        skills: ['coding'],
        tools: ['git'],
      });
    });

    it('maxInstances=null → 视为不修改（不写 capabilities、不下发命令）', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        capabilities: { maxInstances: 5, skills: ['coding'] },
      });
      prisma.worker.update.mockResolvedValue(workerRow());

      await service.updateDefaultModel('w_0000000001', { maxInstances: null });

      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: {},
      });
      expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
    });

    it('defaultModelId 与 maxInstances 同时提供 → 两者都落库且各自生效', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        capabilities: { maxInstances: 2, skills: ['coding'] },
      });
      prisma.worker.update.mockResolvedValue(
        workerRow({
          defaultModelId: 'opencode-go/deepseek-v4-flash',
          capabilities: { maxInstances: 7, skills: ['coding'] },
        }),
      );

      const view = await service.updateDefaultModel('w_0000000001', {
        defaultModelId: 'opencode-go/deepseek-v4-flash',
        maxInstances: 7,
      });

      expect(modelsService.findCatalogByRef).toHaveBeenCalledWith(
        'opencode-go/deepseek-v4-flash',
      );
      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: {
          defaultModelId: 'opencode-go/deepseek-v4-flash',
          capabilities: { maxInstances: 7, skills: ['coding'] },
        },
      });
      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        {
          type: 'set-max-instances',
          resourceVersion: 'set-max-instances',
          payload: { maxInstances: 7 },
        },
      ]);
      expect(view.defaultModelId).toBe('opencode-go/deepseek-v4-flash');
    });

    it('capabilities 为 null → maxInstances 合并进空对象（不抛错）', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        capabilities: null,
      });
      prisma.worker.update.mockResolvedValue(
        workerRow({ capabilities: { maxInstances: 3 } }),
      );

      await service.updateDefaultModel('w_0000000001', { maxInstances: 3 });

      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: { capabilities: { maxInstances: 3 } },
      });
    });

    it('maxInstances 提供但 worker 不存在 → 404，不落库不下发', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(
        service.updateDefaultModel('w_unknown', { maxInstances: 4 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.worker.update).not.toHaveBeenCalled();
      expect(service['pendingCommands'].has('w_unknown')).toBe(false);
    });

    it('命令类型字面量 set-max-instances（双端契约：worker 按此字符串分发）', () => {
      expect(WORKER_COMMAND_TYPES.SET_MAX_INSTANCES).toBe('set-max-instances');
    });

    describe('UpdateWorkerModelDto 校验（maxInstances 1..64 整数）', () => {
      const invalidProps = async (obj: object) =>
        (await validate(plainToInstance(UpdateWorkerModelDto, obj))).map(
          (e) => e.property,
        );

      it('maxInstances=0 → 拒绝（@Min(1)）', async () => {
        expect(await invalidProps({ maxInstances: 0 })).toContain(
          'maxInstances',
        );
      });

      it('maxInstances=65 → 拒绝（@Max(64)）', async () => {
        expect(await invalidProps({ maxInstances: 65 })).toContain(
          'maxInstances',
        );
      });

      it('maxInstances 非整数（3.5 / 字符串）→ 拒绝（@IsInt）', async () => {
        expect(await invalidProps({ maxInstances: 3.5 })).toContain(
          'maxInstances',
        );
        expect(await invalidProps({ maxInstances: '3' })).toContain(
          'maxInstances',
        );
      });

      it('maxInstances 边界 1/64 与 null/缺省 → 通过', async () => {
        expect(await invalidProps({ maxInstances: 1 })).toEqual([]);
        expect(await invalidProps({ maxInstances: 64 })).toEqual([]);
        expect(await invalidProps({ maxInstances: null })).toEqual([]);
        expect(
          await invalidProps({
            defaultModelId: 'opencode-go/deepseek-v4-flash',
          }),
        ).toEqual([]);
      });
    });
  });

  describe('UX-01 远程生命周期（requestRestart/requestShutdown）', () => {
    it('requestRestart：worker 存在 → enqueueCommand restart（一次有效，心跳取出执行）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });

      const result = await service.requestRestart('w_0000000001');

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        { type: 'restart', resourceVersion: 'remote-restart' },
      ]);
      expect(result).toEqual({
        workerId: 'w_0000000001',
        command: 'restart',
        queued: true,
      });
    });

    it('requestRestart：worker 不存在 → 404 WORKER_NOT_FOUND，不入队', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(service.requestRestart('w_unknown')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(service['pendingCommands'].has('w_unknown')).toBe(false);
    });

    it('requestShutdown：worker 存在 → enqueueCommand shutdown + 立即标 offline，返回确认', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue(
        workerRow({ status: WORKER_STATUS.OFFLINE }),
      );

      const result = await service.requestShutdown('w_0000000001');

      expect(service['pendingCommands'].get('w_0000000001')).toEqual([
        { type: 'shutdown', resourceVersion: 'remote-shutdown' },
      ]);
      expect(prisma.worker.update).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
        data: { status: WORKER_STATUS.OFFLINE },
      });
      expect(result).toEqual({
        workerId: 'w_0000000001',
        command: 'shutdown',
        queued: true,
        status: WORKER_STATUS.OFFLINE,
      });
    });

    it('requestShutdown：worker 不存在 → 404，不入队不更新', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(service.requestShutdown('w_unknown')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(service['pendingCommands'].has('w_unknown')).toBe(false);
      expect(prisma.worker.update).not.toHaveBeenCalled();
    });

    it('requestShutdown：标记 offline 时同步清理该 worker 的 mcpStatus 内存态', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue(
        workerRow({ status: WORKER_STATUS.OFFLINE }),
      );
      service['workerMcpStatus'].set('w_0000000001', [
        { serverName: 'gitee-ent', status: 'connected' },
      ]);

      await service.requestShutdown('w_0000000001');

      expect(service['workerMcpStatus'].has('w_0000000001')).toBe(false);
    });

    it('requestRestart 命令经心跳取出即清空（一次有效，与 reload-config 同通道）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});

      await service.requestRestart('w_0000000001');

      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
      };
      const result = await service.heartbeat('w_0000000001', dto);
      expect(result.commands).toEqual([
        { type: 'restart', resourceVersion: 'remote-restart' },
      ]);

      const second = await service.heartbeat('w_0000000001', dto);
      expect(second.commands).toBeUndefined();
    });
  });

  describe('LifecycleManager 骨架', () => {
    it.each(['createInstance', 'abortSession', 'dispatchPrompt'] as const)(
      '%s 抛出 NotImplementedException（T10 接 WorkerClient 前不实现）',
      async (method) => {
        await expect(
          (
            service[method] as (
              a: string,
              b: string,
              c?: string,
            ) => Promise<never>
          )('w_1', 's_1', 'prompt'),
        ).rejects.toBeInstanceOf(NotImplementedException);
      },
    );
  });

  describe('remove（DELETE /workers/:id 删除离线 worker）', () => {
    it('offline → 事务内清理全部关联后物理删除，返回 {id, deleted:true}', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        status: WORKER_STATUS.OFFLINE,
      });

      const result = await service.remove('w_0000000001');

      // 事务 batch 数组顺序：availability 硬删 → instances 硬删 → sessions 置空 →
      // teams/team_members 首选 worker 置空 → worker 删（Agent.workerId 列已摘除）
      const [txOps] = prisma.$transaction.mock.calls[0] as unknown as [
        Array<() => Promise<unknown>>,
      ];
      expect(txOps).toHaveLength(6);
      expect(prisma.workerModelAvailability.deleteMany).toHaveBeenCalledWith({
        where: { workerId: 'w_0000000001' },
      });
      expect(prisma.taskGroupInstance.deleteMany).toHaveBeenCalledWith({
        where: { workerId: 'w_0000000001' },
      });
      expect(prisma.session.updateMany).toHaveBeenCalledWith({
        where: { workerId: 'w_0000000001' },
        data: { workerId: null, instanceRef: null },
      });
      expect(prisma.team.updateMany).toHaveBeenCalledWith({
        where: { preferredWorkerId: 'w_0000000001' },
        data: { preferredWorkerId: null },
      });
      expect(prisma.teamMember.updateMany).toHaveBeenCalledWith({
        where: { preferredWorkerId: 'w_0000000001' },
        data: { preferredWorkerId: null },
      });
      expect(prisma.worker.delete).toHaveBeenCalledWith({
        where: { id: 'w_0000000001' },
      });
      expect(result).toEqual({ id: 'w_0000000001', deleted: true });
    });

    it('online → 409 WORKER_ONLINE_NOT_REMOVABLE，不删除不清理', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        status: WORKER_STATUS.ONLINE,
      });

      await expect(service.remove('w_0000000001')).rejects.toMatchObject({
        response: { code: 'WORKER_ONLINE_NOT_REMOVABLE' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.worker.delete).not.toHaveBeenCalled();
    });

    it('degraded → 409（仅 offline 可删）', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        status: WORKER_STATUS.DEGRADED,
      });

      await expect(service.remove('w_0000000001')).rejects.toMatchObject({
        response: { code: 'WORKER_ONLINE_NOT_REMOVABLE' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('worker 不存在 → 404 WORKER_NOT_FOUND', async () => {
      prisma.worker.findUnique.mockResolvedValue(null);

      await expect(service.remove('w_unknown')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('删除成功同步清理 workerMcpStatus 与 pendingCommands 内存态', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        status: WORKER_STATUS.OFFLINE,
      });
      service['workerMcpStatus'].set('w_0000000001', [
        { serverName: 'gitee-ent', status: 'connected' },
      ]);
      service.enqueueCommand('w_0000000001', {
        type: 'reload-config',
        resourceVersion: 'v9',
      });

      await service.remove('w_0000000001');

      expect(service['workerMcpStatus'].has('w_0000000001')).toBe(false);
      expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
    });
  });

  describe('toWorkerView：capabilities 剔除重量级 models（回归：详情响应曾达 253KB）', () => {
    it('findOne 返回的 capabilities 不含 models，但保留其余字段', async () => {
      const bigModels = Array.from({ length: 5000 }, (_, i) => `prov/m${i}`);
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_1',
        name: 'w',
        opencodeVersion: '1.18.30',
        capabilities: {
          maxInstances: 5,
          skills: ['s1'],
          tools: ['t1'],
          port: 4000,
          baseUrl: 'http://worker:4000',
          execPort: 4198,
          models: bigModels, // serve 探测的全量目录（仅注册入库用）
          executableModels: ['opencode/big-pickle'], // 真正可执行（前端展示用）
        },
        load: { instances: 0 },
        status: 'online',
        lastHeartbeatAt: new Date(),
        registeredAt: new Date(),
        defaultModelId: null,
      });

      const view = await service.findOne('w_1');
      const caps = view.capabilities as Record<string, unknown>;

      // 重量级字段必须剔除
      expect(caps.models).toBeUndefined();
      // 其余字段原样保留（前端各卡片依赖）
      expect(caps.maxInstances).toBe(5);
      expect(caps.skills).toEqual(['s1']);
      expect(caps.tools).toEqual(['t1']);
      expect(caps.port).toBe(4000);
      expect(caps.baseUrl).toBe('http://worker:4000');
      expect(caps.execPort).toBe(4198);
      expect(caps.executableModels).toEqual(['opencode/big-pickle']);
    });

    it('capabilities 为 null/缺失 → 原样返回 null，不抛错', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_2',
        name: 'w',
        opencodeVersion: '1.18.30',
        capabilities: null,
        load: null,
        status: 'online',
        lastHeartbeatAt: null,
        registeredAt: new Date(),
        defaultModelId: null,
      });
      const view = await service.findOne('w_2');
      expect(view.capabilities).toBeNull();
    });
  });

  describe('workerSupportsAgentPolicies（Todo 14 能力位门：enabled && names.includes）', () => {
    const NAMES = [
      'vteam-plan',
      'vteam-product',
      'vteam-architect',
      'vteam-developer',
      'vteam-tester',
      'vteam-project_manager',
      'vteam-librarian',
    ];

    it('enabled=true 且 names 含候选 agent → true', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: true, names: NAMES },
            },
          },
          'vteam-developer',
        ),
      ).toBe(true);
    });

    it('enabled=true 但 names 不含候选 agent → false（stale-true 防护）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: true, names: NAMES },
            },
          },
          'vteam-unknown',
        ),
      ).toBe(false);
    });

    it('enabled=false（含完整 names）→ false', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: false, names: NAMES },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('enabled=false + names=[]（中性化）→ false', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: false, names: [] },
            },
          },
          'vteam-plan',
        ),
      ).toBe(false);
    });

    it('旧 worker（无 agentPolicies 字段）→ false', () => {
      expect(
        workerSupportsAgentPolicies(
          { capabilities: { maxInstances: 5, skills: [], tools: [] } },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('worker 为 null/undefined 或 capabilities 缺失 → false，不抛错', () => {
      expect(workerSupportsAgentPolicies(null, 'vteam-developer')).toBe(false);
      expect(workerSupportsAgentPolicies(undefined, 'vteam-developer')).toBe(
        false,
      );
      expect(workerSupportsAgentPolicies({}, 'vteam-developer')).toBe(false);
    });

    it('残缺形状（names 非数组 / enabled 非 true）→ false', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              agentPolicies: { enabled: true, names: 'vteam-developer' },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
      expect(
        workerSupportsAgentPolicies(
          { capabilities: { agentPolicies: { enabled: 1, names: NAMES } } },
          'vteam-developer',
        ),
      ).toBe(false);
    });
  });

  /**
   * 批次 D-2：能力位门的**陈旧**语义（真值表）。
   *
   * ⚠️ 为什么陈旧要放行：批次 D-1 起中性化路径**保留**受管块（权限集不放大）；但门若把
   * `enabled:false` 一律判成「不支持」⇒ 派发时**丢掉 agent 名** ⇒ opencode 退回**引擎默认
   * agent** ⇒ 角色 `permissions[]` 对该轮**不生效** ⇒ 权限**放大**（平台声明 ≠ 运行时行为）。
   * 受管块既然还在本地，点名该 agent 就落到**上次已知**的角色权限集上 ⇒ 门须放行。
   */
  describe('workerSupportsAgentPolicies（批次 D-2：陈旧报告 + 上次已知名 → 仍放行）', () => {
    const STALE_NAMES = ['vteam-developer', 'vteam-tester'];

    it('陈旧报告（stale=true）且 names 含候选 → true（点名落到保留的权限集上）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: {
                enabled: false,
                names: STALE_NAMES,
                stale: true,
              },
            },
          },
          'vteam-developer',
        ),
      ).toBe(true);
    });

    it('陈旧报告但 names **不含**候选 → false（该 agent 从未定义给它，点名会 agent-not-found）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: {
                enabled: false,
                names: STALE_NAMES,
                stale: true,
              },
            },
          },
          'vteam-unknown',
        ),
      ).toBe(false);
    });

    it('陈旧报告但 names 为空（从未成功注入过 ⇒ 本地无受管块）→ false', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: false, names: [], stale: true },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('enabled=false 且**无** stale 标记（批次 D-1 旧形状）→ false（不猜本地有没有受管块）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: false, names: STALE_NAMES },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('旧 worker（**无** agentPolicies 字段）→ false（该路径不变，非本批回归面）', () => {
      expect(
        workerSupportsAgentPolicies(
          { capabilities: { maxInstances: 5, skills: [], tools: [] } },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('残缺形状：陈旧 + names 非数组 → false', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              agentPolicies: {
                enabled: false,
                names: 'vteam-developer',
                stale: true,
              },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('残缺形状：陈旧 + stale 非 true（truthy 字符串）→ false（只认布尔 true）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              agentPolicies: {
                enabled: false,
                names: STALE_NAMES,
                stale: 'yes',
              },
            },
          },
          'vteam-developer',
        ),
      ).toBe(false);
    });

    it('新鲜报告（enabled=true + names 含候选）→ true（行为不变）', () => {
      expect(
        workerSupportsAgentPolicies(
          {
            capabilities: {
              maxInstances: 5,
              agentPolicies: { enabled: true, names: STALE_NAMES },
            },
          },
          'vteam-developer',
        ),
      ).toBe(true);
    });

    it('workerAgentPoliciesStale：只认 stale === true（新鲜/缺席/旧 worker 均 false）', () => {
      expect(
        workerAgentPoliciesStale({
          capabilities: {
            agentPolicies: { enabled: false, names: STALE_NAMES, stale: true },
          },
        }),
      ).toBe(true);
      expect(
        workerAgentPoliciesStale({
          capabilities: {
            agentPolicies: { enabled: true, names: STALE_NAMES },
          },
        }),
      ).toBe(false);
      expect(
        workerAgentPoliciesStale({
          capabilities: {
            agentPolicies: { enabled: false, names: STALE_NAMES },
          },
        }),
      ).toBe(false);
      expect(workerAgentPoliciesStale({ capabilities: {} })).toBe(false);
      expect(workerAgentPoliciesStale(null)).toBe(false);
      expect(workerAgentPoliciesStale(undefined)).toBe(false);
    });
  });

  describe('assignWorker（模型要求匹配，md_ 主键与 provider/model 双形态）', () => {
    const workerRow = (over: Record<string, unknown> = {}) => ({
      id: 'w_1',
      status: WORKER_STATUS.ONLINE,
      opencodeVersion: '1.18.32',
      defaultModelId: null,
      capabilities: { maxInstances: 10 },
      load: { instances: 0 },
      modelAvailabilities: [
        {
          modelId: 'md_9',
          model: { enabled: true, providerID: 'opencode', modelID: 'm1' },
        },
      ],
      ...over,
    });

    beforeEach(() => {
      prisma.worker.findMany.mockResolvedValue([workerRow()]);
    });

    it('modelId 为 md_ 主键 → 命中（agents.defaultModelId 实际形态；曾致「无可用 worker」）', async () => {
      await expect(service.assignWorker({ modelId: 'md_9' })).resolves.toBe(
        'w_1',
      );
    });

    it('modelId 为 provider/model 引用 → 命中（原口径保持）', async () => {
      await expect(
        service.assignWorker({ modelId: 'opencode/m1' }),
      ).resolves.toBe('w_1');
    });

    it('模型不在该 worker 可用集 → 拒绝（null）', async () => {
      await expect(
        service.assignWorker({ modelId: 'md_other' }),
      ).resolves.toBeNull();
    });

    it('可用性行 enabled=false → 不算可用（null）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        workerRow({
          modelAvailabilities: [
            {
              modelId: 'md_9',
              model: { enabled: false, providerID: 'opencode', modelID: 'm1' },
            },
          ],
        }),
      ]);
      await expect(
        service.assignWorker({ modelId: 'opencode/m1' }),
      ).resolves.toBeNull();
    });
  });

  describe('assignWorker（首选 worker 置顶：候选内偏好 + 回退矩阵）', () => {
    /** 置顶用例专用行：默认 online / 版本 1.18.32 / maxInstances=10 / 已上报 m1。 */
    const pinRow = (over: Record<string, unknown> = {}) => ({
      id: 'w_pin',
      status: WORKER_STATUS.ONLINE,
      opencodeVersion: '1.18.32',
      defaultModelId: null,
      capabilities: { maxInstances: 10 },
      load: { instances: 0 },
      modelAvailabilities: [
        {
          modelId: 'md_9',
          model: { enabled: true, providerID: 'opencode', modelID: 'm1' },
        },
      ],
      ...over,
    });

    let warnSpy: jest.SpyInstance;
    beforeEach(() => {
      warnSpy = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => {});
    });
    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('置顶在线且通过四过滤 → 命中置顶，且不受容量排序影响（置顶容量更低也照样选它）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({
          id: 'w_big',
          load: { instances: 0 },
          capabilities: { maxInstances: 99 },
        }),
        pinRow({
          id: 'w_pin',
          load: { instances: 9 },
          capabilities: { maxInstances: 10 },
        }),
      ]);

      await expect(
        service.assignWorker({ preferredWorkerId: 'w_pin' }),
      ).resolves.toBe('w_pin');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('无参调用 assignWorker() 零回归：候选集与顺序与今日一致（保护 9 处无参调用方）', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_busy', load: { instances: 4 } }),
        pinRow({ id: 'w_idle', load: { instances: 1 } }),
        pinRow({
          id: 'w_degraded',
          status: WORKER_STATUS.DEGRADED,
          load: { instances: 0 },
        }),
        pinRow({
          id: 'w_offline',
          status: WORKER_STATUS.OFFLINE,
          load: { instances: 0 },
        }),
        pinRow({
          id: 'w_v1',
          opencodeVersion: '1.17.0',
          load: { instances: 0 },
        }),
      ]);

      // 今日行为：无参时过滤③不生效 → w_v1(容量10) 胜出；显式 opencodeVersion 时 w_v1 被过滤
      // → w_idle(9) > w_busy(6)；degraded 永远排后；offline 被过滤①排除
      await expect(service.assignWorker()).resolves.toBe('w_v1');
      await expect(
        service.assignWorker({ opencodeVersion: '1.18.32' }),
      ).resolves.toBe('w_idle');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('置顶 offline → 软回退到自动调度 + warn，且不抛异常', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_pin', status: WORKER_STATUS.OFFLINE }),
        pinRow({ id: 'w_other' }),
      ]);

      // 绝不能因置顶不可用而 throw
      await expect(
        service.assignWorker({ preferredWorkerId: 'w_pin' }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('w_pin');
      expect(String(warnSpy.mock.calls[0][0])).toContain('未命中');
    });

    it('置顶 degraded → 仍命中置顶（degraded 通过四过滤），但 warn 告知绕过了 online 优先排序', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_online', load: { instances: 5 } }),
        pinRow({ id: 'w_pin', status: WORKER_STATUS.DEGRADED }),
      ]);

      await expect(
        service.assignWorker({ preferredWorkerId: 'w_pin' }),
      ).resolves.toBe('w_pin');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('degraded');
    });

    it('置顶 id 不在候选集（行缺失）→ 回退 + warn（文案不谎称行缺失与 offline 两种原因）', async () => {
      prisma.worker.findMany.mockResolvedValue([pinRow({ id: 'w_other' })]);

      await expect(
        service.assignWorker({ preferredWorkerId: 'w_gone' }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('w_gone');
      expect(String(warnSpy.mock.calls[0][0])).toContain('不在候选集中');
      expect(String(warnSpy.mock.calls[0][0])).toContain('不可区分');
    });

    it('置顶容量耗尽 → 回退 + warn', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_pin', load: { instances: 10 } }),
        pinRow({ id: 'w_other' }),
      ]);

      await expect(
        service.assignWorker({ preferredWorkerId: 'w_pin' }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('未通过既有过滤');
    });

    it('置顶 opencodeVersion 不符 → 回退 + warn', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_pin', opencodeVersion: '1.17.0' }),
        pinRow({ id: 'w_other', opencodeVersion: '1.18.32' }),
      ]);

      await expect(
        service.assignWorker({
          preferredWorkerId: 'w_pin',
          opencodeVersion: '1.18.32',
        }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain(
        'opencodeVersion=1.17.0',
      );
    });

    it('B1：modelId 非空且置顶 worker 从未上报模型能力（availability 为空）→ 视为未命中，回退 + warn', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_pin', modelAvailabilities: [] }),
        // w_other 容量更高，回退重排才不会被同容量的 w_pin 抢回（否则属计划所述
        // 「回退后重排仍可能选回它」的有意行为，不是本例要断言的点）
        pinRow({
          id: 'w_other',
          capabilities: { maxInstances: 99 },
          modelAvailabilities: [
            {
              modelId: 'md_9',
              model: { enabled: true, providerID: 'opencode', modelID: 'm1' },
            },
          ],
        }),
      ]);

      await expect(
        service.assignWorker({
          preferredWorkerId: 'w_pin',
          modelId: 'opencode/m1',
        }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('B1');
    });

    it('B1 不误伤自动调度：同一「availability 为空」worker 在无置顶时仍按今日语义被选中', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_legacy', modelAvailabilities: [] }),
      ]);

      await expect(
        service.assignWorker({ modelId: 'opencode/m1' }),
      ).resolves.toBe('w_legacy');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('置顶有 availability 但全部不匹配 → 过滤④排除，回退 + warn', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({
          id: 'w_pin',
          modelAvailabilities: [
            {
              modelId: 'md_x',
              model: {
                enabled: true,
                providerID: 'opencode',
                modelID: 'other',
              },
            },
          ],
        }),
        pinRow({ id: 'w_other' }),
      ]);

      await expect(
        service.assignWorker({
          preferredWorkerId: 'w_pin',
          modelId: 'opencode/m1',
        }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('置顶 availability 匹配但 enabled=false → 过滤④排除，回退 + warn', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({
          id: 'w_pin',
          modelAvailabilities: [
            {
              modelId: 'md_9',
              model: { enabled: false, providerID: 'opencode', modelID: 'm1' },
            },
          ],
        }),
        pinRow({ id: 'w_other' }),
      ]);

      await expect(
        service.assignWorker({
          preferredWorkerId: 'w_pin',
          modelId: 'opencode/m1',
        }),
      ).resolves.toBe('w_other');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('置顶不可用且无任何候选 → 返回 null 而非 throw「无可用 worker」', async () => {
      prisma.worker.findMany.mockResolvedValue([
        pinRow({ id: 'w_pin', status: WORKER_STATUS.OFFLINE }),
      ]);

      await expect(
        service.assignWorker({ preferredWorkerId: 'w_pin' }),
      ).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  // worker-self-update Todo 2：代码版本通道。上报值落 `workers.code_version`；
  // 期望值来自 env CODE_VERSION，仅出现在心跳响应（纯信息字段）。
  describe('codeVersion（worker-self-update Todo 2）', () => {
    const originalCodeVersion = process.env.CODE_VERSION;

    beforeEach(() => {
      delete process.env.CODE_VERSION;
    });

    afterAll(() => {
      if (originalCodeVersion === undefined) {
        delete process.env.CODE_VERSION;
      } else {
        process.env.CODE_VERSION = originalCodeVersion;
      }
    });

    const heartbeatDto = () => {
      const dto = new HeartbeatWorkerDto();
      dto.workerId = 'w_0000000001';
      dto.load = { instances: 0 };
      dto.health = 'ok';
      return dto;
    };

    describe('register 持久化', () => {
      it('worker 上报 codeVersion → upsert create/update 都写入该列', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();
        dto.codeVersion = 'abc1234';

        await service.register('secret-token', dto);

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect(args.create.codeVersion).toBe('abc1234');
        expect(args.update.codeVersion).toBe('abc1234');
      });

      it('旧 worker 不带 codeVersion → 该键整键缺席（保留已有值，不写 null）', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();
        expect(dto.codeVersion).toBeUndefined();

        await expect(
          service.register('secret-token', dto),
        ).resolves.toBeDefined();

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect('codeVersion' in args.create).toBe(false);
        expect('codeVersion' in args.update).toBe(false);
      });

      it('空串/纯空白上报 → 视为未上报（不写列），旧 worker 兼容不炸', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        for (const blank of ['', '   ']) {
          const dto = registerDto();
          dto.codeVersion = blank;
          await expect(
            service.register('secret-token', dto),
          ).resolves.toBeDefined();
        }
        const calls = prisma.worker.upsert.mock.calls;
        expect('codeVersion' in calls[0][0].create).toBe(false);
        expect('codeVersion' in calls[1][0].update).toBe(false);
      });

      it('超长上报截断到 191（不因 MySQL 1406 让注册整体失败）', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();
        dto.codeVersion = 'z'.repeat(400);

        await service.register('secret-token', dto);

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect(args.create.codeVersion).toHaveLength(191);
      });
    });

    describe('heartbeat 持久化', () => {
      beforeEach(() => {
        prisma.worker.findUnique.mockResolvedValue(workerRow());
        prisma.worker.update.mockResolvedValue(workerRow());
      });

      it('心跳携带 codeVersion → update 写入（滚动更新后心跳即刷新当前版本）', async () => {
        const dto = heartbeatDto();
        dto.codeVersion = 'def5678';

        await service.heartbeat('w_0000000001', dto);

        const [args] = prisma.worker.update.mock.calls[0];
        expect(args.data.codeVersion).toBe('def5678');
      });

      it('旧 worker 心跳不带 codeVersion → 该键整键缺席（保留 register 上报的值）', async () => {
        const dto = heartbeatDto();

        await expect(
          service.heartbeat('w_0000000001', dto),
        ).resolves.toBeDefined();

        const [args] = prisma.worker.update.mock.calls[0];
        expect('codeVersion' in args.data).toBe(false);
      });
    });

    describe('心跳响应 expectedVersion（纯信息字段）', () => {
      beforeEach(() => {
        prisma.worker.findUnique.mockResolvedValue(workerRow());
        prisma.worker.update.mockResolvedValue(workerRow());
      });

      it('env CODE_VERSION 有值 → 响应携带 expectedVersion', async () => {
        process.env.CODE_VERSION = 'deploy-tag-1';

        const result = await service.heartbeat('w_0000000001', heartbeatDto());

        expect(result.expectedVersion).toBe('deploy-tag-1');
      });

      it('env 缺省 → 响应不含 expectedVersion 键（不下发期望 = 无更新语义）', async () => {
        delete process.env.CODE_VERSION;

        const result = await service.heartbeat('w_0000000001', heartbeatDto());

        expect('expectedVersion' in result).toBe(false);
      });

      it('env 空串/纯空白 → 同缺省（不产生「期望版本为空」这种假期望）', async () => {
        for (const blank of ['', '  ']) {
          process.env.CODE_VERSION = blank;
          const result = await service.heartbeat(
            'w_0000000001',
            heartbeatDto(),
          );
          expect('expectedVersion' in result).toBe(false);
        }
      });

      it('与既有 T4a commands 通道并存：两者同时下发且互不影响（Todo 3 入队点回归守卫）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-1';
        service.enqueueCommand('w_0000000001', {
          type: 'reload-config',
          resourceVersion: 'rv-1',
        });

        const result = await service.heartbeat('w_0000000001', heartbeatDto());

        expect(result.commands).toEqual([
          { type: 'reload-config', resourceVersion: 'rv-1' },
        ]);
        expect(result.expectedVersion).toBe('deploy-tag-1');
        // 旧字段一个不少、取值不变（向后兼容）。
        expect(result.workerId).toBe('w_0000000001');
        expect(result.status).toBe(WORKER_STATUS.ONLINE);
        expect(typeof result.lastHeartbeatAt).toBe('string');
      });

      it('无 commands 时仍不下发 commands 键，expectedVersion 独立生效', async () => {
        process.env.CODE_VERSION = 'deploy-tag-1';

        const result = await service.heartbeat('w_0000000001', heartbeatDto());

        expect('commands' in result).toBe(false);
        expect(result.expectedVersion).toBe('deploy-tag-1');
      });
    });

    describe('旧 worker 全程兼容（无 codeVersion 的真实旧载荷）', () => {
      it('register + 心跳均不含 codeVersion → 成功上线且响应结构合法', async () => {
        delete process.env.CODE_VERSION;
        prisma.worker.upsert.mockResolvedValue(workerRow());
        prisma.worker.findUnique.mockResolvedValue(workerRow());
        prisma.worker.update.mockResolvedValue(workerRow());

        const registerResult = await service.register(
          'secret-token',
          registerDto(),
        );
        expect(registerResult).toEqual({
          workerId: 'w_0000000001',
          heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
          serverTime: expect.any(String),
          maxInstances: 5,
        });

        const heartbeatResult = await service.heartbeat(
          'w_0000000001',
          heartbeatDto(),
        );
        expect(heartbeatResult).toEqual({
          workerId: 'w_0000000001',
          status: WORKER_STATUS.ONLINE,
          lastHeartbeatAt: expect.any(String),
          maxInstances: 5,
        });
      });
    });
  });

  describe('update-worker（worker-self-update Todo 3）', () => {
    const originalCodeVersion = process.env.CODE_VERSION;

    beforeEach(() => {
      delete process.env.CODE_VERSION;
    });

    afterAll(() => {
      if (originalCodeVersion === undefined) {
        delete process.env.CODE_VERSION;
      } else {
        process.env.CODE_VERSION = originalCodeVersion;
      }
    });

    const hbDto = () => {
      const dto = new HeartbeatWorkerDto();
      dto.workerId = 'w_0000000001';
      dto.load = { instances: 0 };
      dto.health = 'ok';
      return dto;
    };

    /** 入队一条 update-worker（等价于已经点过一次【更新】）。 */
    const queueUpdate = (version = 'deploy-tag-2') => {
      service.enqueueCommand('w_0000000001', {
        type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
        resourceVersion: version,
      });
    };

    beforeEach(() => {
      prisma.worker.findUnique.mockResolvedValue(workerRow());
      prisma.worker.update.mockResolvedValue(workerRow());
    });

    describe('POST /workers/:id/update（端点矩阵）', () => {
      it('在线 worker → 200：入队既有 pendingCommands 通道的 update-worker 命令', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';

        const result = await service.requestUpdate('w_0000000001');

        expect(result).toEqual({ status: 'pending', version: 'deploy-tag-2' });
        expect(service['pendingCommands'].get('w_0000000001')).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
          },
        ]);
      });

      it('复用 T4a 信封 {type, resourceVersion}：不新建并行指令字段/map（worker 侧按 type 分发）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';

        await service.requestUpdate('w_0000000001');

        const queued = service['pendingCommands'].get('w_0000000001');
        expect(queued).toHaveLength(1);
        // 无 payload：目标版本就是 resourceVersion（与 model-credentials 同形）
        expect(queued?.[0]).not.toHaveProperty('payload');
        expect(Object.keys(queued![0]).sort()).toEqual([
          'resourceVersion',
          'type',
        ]);
      });

      it('幂等：已排队 update-worker → 200 且响应逐字相同、不重复入队', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        const first = await service.requestUpdate('w_0000000001');
        const second = await service.requestUpdate('w_0000000001');

        expect(second).toEqual(first);
        expect(service['pendingCommands'].get('w_0000000001')).toHaveLength(1);
      });

      it('幂等语义诚实：env 在两次点击之间变了 → 返回真正会被执行的那条指令版本', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        await service.requestUpdate('w_0000000001');
        process.env.CODE_VERSION = 'deploy-tag-3';

        const result = await service.requestUpdate('w_0000000001');

        expect(result).toEqual({ status: 'pending', version: 'deploy-tag-2' });
        expect(service['pendingCommands'].get('w_0000000001')).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
          },
        ]);
      });

      it('强制更新：已排队空闲版时再请求强制 → 替换为强制版（只保留一条）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        await service.requestUpdate('w_0000000001');

        await service.requestUpdate('w_0000000001', true);

        expect(service['pendingCommands'].get('w_0000000001')).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
            payload: { force: true },
          },
        ]);
      });

      it('不降级：已排队强制版时请求空闲版 → 保持强制版', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        await service.requestUpdate('w_0000000001', true);

        const result = await service.requestUpdate('w_0000000001', false);

        expect(result).toEqual({ status: 'pending', version: 'deploy-tag-2' });
        expect(service['pendingCommands'].get('w_0000000001')).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
            payload: { force: true },
          },
        ]);
      });

      it('worker 不存在 → 404 WORKER_NOT_FOUND，不入队', async () => {
        prisma.worker.findUnique.mockResolvedValue(null);

        await expect(service.requestUpdate('w_unknown')).rejects.toMatchObject({
          response: { code: WORKER_ERRORS.WORKER_NOT_FOUND },
        });
        expect(service['pendingCommands'].size).toBe(0);
      });

      it('offline worker → 409 WORKER_OFFLINE_UPDATE_UNREACHABLE（离线收不到心跳指令）', async () => {
        prisma.worker.findUnique.mockResolvedValue(
          workerRow({ status: WORKER_STATUS.OFFLINE }),
        );

        await expect(
          service.requestUpdate('w_0000000001'),
        ).rejects.toMatchObject({
          response: { code: WORKER_ERRORS.WORKER_OFFLINE_UPDATE_UNREACHABLE },
        });
        expect(service['pendingCommands'].size).toBe(0);
      });

      it('degraded worker → 200（降权≠离线，仍有心跳可取指令）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.worker.findUnique.mockResolvedValue(
          workerRow({ status: WORKER_STATUS.DEGRADED }),
        );

        await expect(service.requestUpdate('w_0000000001')).resolves.toEqual({
          status: 'pending',
          version: 'deploy-tag-2',
        });
      });

      it('env CODE_VERSION 缺省 → 409 WORKER_UPDATE_NO_EXPECTED_VERSION，不入队', async () => {
        delete process.env.CODE_VERSION;

        await expect(
          service.requestUpdate('w_0000000001'),
        ).rejects.toMatchObject({
          response: { code: WORKER_ERRORS.WORKER_UPDATE_NO_EXPECTED_VERSION },
        });
        expect(service['pendingCommands'].size).toBe(0);
      });

      it('env CODE_VERSION 空串/纯空白 → 同缺省（不下发无目标的指令）', async () => {
        for (const blank of ['', '   ']) {
          process.env.CODE_VERSION = blank;
          await expect(
            service.requestUpdate('w_0000000001'),
          ).rejects.toMatchObject({
            response: { code: WORKER_ERRORS.WORKER_UPDATE_NO_EXPECTED_VERSION },
          });
        }
        expect(service['pendingCommands'].size).toBe(0);
      });

      it('离线判定先于期望版本判定（离线 worker 不因缺 CODE_VERSION 报另一种错）', async () => {
        delete process.env.CODE_VERSION;
        prisma.worker.findUnique.mockResolvedValue(
          workerRow({ status: WORKER_STATUS.OFFLINE }),
        );

        await expect(
          service.requestUpdate('w_0000000001'),
        ).rejects.toMatchObject({
          response: { code: WORKER_ERRORS.WORKER_OFFLINE_UPDATE_UNREACHABLE },
        });
      });

      it('入队后心跳即下发（端点→通道闭环，一次有效）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        await service.requestUpdate('w_0000000001');

        const result = await service.heartbeat('w_0000000001', hbDto());

        expect(result.commands).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
          },
        ]);
        // 取出即清空（T4a 语义未被破坏）
        const second = await service.heartbeat('w_0000000001', hbDto());
        expect(second.commands).toBeUndefined();
      });
    });

    describe('pending 收敛规则（heartbeat 下发前结算）', () => {
      it('codeVersion 与期望版本对齐 → update-worker 被清除，不再下发（别重复执行）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-2';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toBeUndefined();
        expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
      });

      it('版本仍不一致 → 指令保留并照常下发一次', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-1';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
          },
        ]);
      });

      it('updateState=rolledback → 清除（避免更新↔回滚死循环）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.updateState = 'rolledback';
        dto.codeVersion = 'deploy-tag-1';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toBeUndefined();
        expect(service['pendingCommands'].has('w_0000000001')).toBe(false);
      });

      it('rolledBack=true（一次性标志，不带 updateState）→ 同样清除', async () => {
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.rolledBack = true;

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toBeUndefined();
      });

      it('rolledBack=false / updateState 非回滚态 → 不清除（显式 false ≠ 回滚）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.rolledBack = false;
        dto.updateState = 'downloading';
        dto.codeVersion = 'deploy-tag-1';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toHaveLength(1);
      });

      it('收敛只动 update-worker：同队列的 reload-config/shutdown 原样下发', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        service.enqueueCommand('w_0000000001', {
          type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
          resourceVersion: 'rv-1',
        });
        service.enqueueCommand('w_0000000001', {
          type: WORKER_COMMAND_TYPES.SHUTDOWN,
          resourceVersion: 'remote-shutdown',
        });
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-2';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toEqual([
          { type: WORKER_COMMAND_TYPES.RELOAD_CONFIG, resourceVersion: 'rv-1' },
          {
            type: WORKER_COMMAND_TYPES.SHUTDOWN,
            resourceVersion: 'remote-shutdown',
          },
        ]);
      });

      it('队列里没有 update-worker → 收敛逻辑对 T4a 其它 kind 完全透明', async () => {
        prisma.worker.findUnique.mockResolvedValue(
          workerRow({ status: WORKER_STATUS.OFFLINE }),
        );
        service.enqueueCommand('w_0000000001', {
          type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
          resourceVersion: 'rv-1',
        });
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-2';
        dto.rolledBack = true;

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toEqual([
          { type: WORKER_COMMAND_TYPES.RELOAD_CONFIG, resourceVersion: 'rv-1' },
          {
            type: WORKER_COMMAND_TYPES.RELOAD_CONFIG,
            resourceVersion: expect.any(String),
          },
        ]);
      });

      it('心跳未上报 codeVersion（缺席）→ 不清除（这次不知道 ≠ 已是新版本）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');

        const result = await service.heartbeat('w_0000000001', hbDto());

        expect(result.commands).toHaveLength(1);
      });

      it('dev 版本不算对齐（未知占位不产生假收敛）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.codeVersion = 'dev';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toHaveLength(1);
      });

      it('expectedVersion 未配置 → 无从判断对齐，指令保留', async () => {
        delete process.env.CODE_VERSION;
        queueUpdate('deploy-tag-2');
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-2';

        const result = await service.heartbeat('w_0000000001', dto);

        expect(result.commands).toHaveLength(1);
      });

      it('收敛只影响该 worker：别的 worker 的同 kind 指令不受影响', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        queueUpdate('deploy-tag-2');
        service.enqueueCommand('w_0000000002', {
          type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
          resourceVersion: 'deploy-tag-2',
        });
        const dto = hbDto();
        dto.codeVersion = 'deploy-tag-2';

        await service.heartbeat('w_0000000001', dto);

        expect(service['pendingCommands'].get('w_0000000002')).toEqual([
          {
            type: WORKER_COMMAND_TYPES.UPDATE_WORKER,
            resourceVersion: 'deploy-tag-2',
          },
        ]);
      });
    });

    describe('updateState / rolledBack 持久化（与 codeVersion 同缺席语义）', () => {
      it('register 上报 → upsert create/update 都写入两列', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();
        dto.updateState = 'downloading';
        dto.rolledBack = true;

        await service.register('secret-token', dto);

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect(args.create.updateState).toBe('downloading');
        expect(args.create.rolledBack).toBe(true);
        expect(args.update.updateState).toBe('downloading');
        expect(args.update.rolledBack).toBe(true);
      });

      it('旧 worker 两字段都缺席 → 整键缺席（保留 register 阶段已有值）', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();

        await service.register('secret-token', dto);

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect('updateState' in args.create).toBe(false);
        expect('rolledBack' in args.create).toBe(false);
      });

      it('rolledBack 显式 false → 落 false（与「未上报」可区分，UI 二态）', async () => {
        prisma.worker.upsert.mockResolvedValue(workerRow());
        const dto = registerDto();
        dto.rolledBack = false;

        await service.register('secret-token', dto);

        const [args] = prisma.worker.upsert.mock.calls[0];
        expect(args.create.rolledBack).toBe(false);
      });

      it('心跳上报 → update 刷新两列（执行进度由心跳刷新最快）', async () => {
        const dto = hbDto();
        dto.updateState = 'restarting';
        dto.rolledBack = false;

        await service.heartbeat('w_0000000001', dto);

        const [args] = prisma.worker.update.mock.calls[0];
        expect(args.data.updateState).toBe('restarting');
        expect(args.data.rolledBack).toBe(false);
      });

      it('心跳未上报 → 两键整键缺席（不清空 UI 正在展示的上次结果）', async () => {
        await service.heartbeat('w_0000000001', hbDto());

        const [args] = prisma.worker.update.mock.calls[0];
        expect('updateState' in args.data).toBe(false);
        expect('rolledBack' in args.data).toBe(false);
      });

      it('非法 updateState 取值（绕过 HTTP 直接调 service）→ 视为未上报，不落脏值', async () => {
        // 绕过 HTTP 的 @IsIn 直达 service：Object.assign 不做字面量类型收窄，
        // 用来构造「DTO 类型上不该出现的脏值」，无需 any/双重断言。
        const dto = Object.assign(hbDto(), { updateState: 'weird-state' });

        await expect(
          service.heartbeat('w_0000000001', dto),
        ).resolves.toBeDefined();

        const [args] = prisma.worker.update.mock.calls[0];
        expect('updateState' in args.data).toBe(false);
      });
    });

    describe('GET /workers 出参（Todo 5 web 消费口径）', () => {
      const summaryRow = (overrides: Record<string, unknown> = {}) => ({
        id: 'w_0000000001',
        name: 'worker-1',
        opencodeVersion: '1.18.14',
        load: { instances: 1 },
        status: WORKER_STATUS.ONLINE,
        lastHeartbeatAt: new Date('2026-08-08T00:00:00Z'),
        registeredAt: new Date('2026-08-08T00:00:00Z'),
        defaultModelId: null,
        codeVersion: 'deploy-tag-1',
        updateState: 'ready-manual',
        rolledBack: 0,
        maxInstances: 5,
        skills: JSON.stringify(['coding']),
        tools: JSON.stringify(['git']),
        ...overrides,
      });

      it('出参含 codeVersion/expectedVersion/updateState/rolledBack/updateAvailable', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.$queryRawUnsafe.mockResolvedValue([summaryRow()]);

        const rows = await service.findAll();

        expect(rows[0]).toMatchObject({
          codeVersion: 'deploy-tag-1',
          expectedVersion: 'deploy-tag-2',
          updateState: 'ready-manual',
          rolledBack: false,
          updateAvailable: true,
        });
      });

      it('版本一致 → updateAvailable=false（UI 不显示可点按钮）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-1';
        prisma.$queryRawUnsafe.mockResolvedValue([summaryRow()]);

        const rows = await service.findAll();

        expect(rows[0].updateAvailable).toBe(false);
      });

      it('旧 worker（两列 NULL / 未上报）→ 出参 null + false，且不误报可更新', async () => {
        delete process.env.CODE_VERSION;
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ codeVersion: null, updateState: null }),
        ]);

        const rows = await service.findAll();

        expect(rows[0]).toMatchObject({
          codeVersion: null,
          expectedVersion: null,
          updateState: null,
          rolledBack: false,
          updateAvailable: false,
        });
      });

      it('旧 Linux worker（未上报 selfUpdate）→ 仍可一键更新，不退化成升级命令', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ name: 'worker-37', codeVersion: 'v1.6.19' }),
        ]);

        const rows = await service.findAll();

        expect(rows[0]).toMatchObject({
          canSelfUpdate: true,
          updateAvailable: true,
        });
        expect(rows[0].upgradeHint).toBeUndefined();
      });

      it('旧 Windows worker（未上报 selfUpdate）→ 仍走升级命令，原因按 Windows 说明', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ name: 'DESKTOP-OLD01', codeVersion: 'v1.6.19' }),
        ]);

        const rows = await service.findAll();

        expect(rows[0].canSelfUpdate).toBe(false);
        expect(rows[0].upgradeHint).toMatchObject({ kind: 'windows' });
        expect(rows[0].upgradeHint?.reason).toContain('Windows');
      });

      it('dev 版本 vs 真期望版本 → updateAvailable=false（未知占位不算不一致）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ codeVersion: 'dev' }),
        ]);

        const rows = await service.findAll();

        expect(rows[0].updateAvailable).toBe(false);
      });

      it('rolledBack 列缺列/非法值 → 归一化为 false（UI 二态，不出 null）', async () => {
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ rolledBack: undefined }),
          summaryRow({ id: 'w_2', rolledBack: 1 }),
          summaryRow({ id: 'w_3', rolledBack: '0' }),
        ]);

        const rows = await service.findAll();

        expect(rows.map((r) => r.rolledBack)).toEqual([false, true, false]);
      });

      it('非法 updateState 列值 → 出参 null（不把脏值透给 UI）', async () => {
        prisma.$queryRawUnsafe.mockResolvedValue([
          summaryRow({ updateState: 'bogus' }),
        ]);

        const rows = await service.findAll();

        expect(rows[0].updateState).toBeNull();
      });

      it('SQL 摘要投影新增三个窄标量列，且仍不整列 select capabilities（1038 根因）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.$queryRawUnsafe.mockResolvedValue([summaryRow()]);

        await service.findAll();

        const sql = prisma.$queryRawUnsafe.mock.calls[0][0] as string;
        expect(sql).toContain('code_version AS codeVersion');
        expect(sql).toContain('update_state AS updateState');
        expect(sql).toContain('rolled_back AS rolledBack');
        // 大 JSON 仍只作为 JSON_EXTRACT 入参，不得成为独立投影列
        expect(sql).not.toMatch(/(^|,)\s*capabilities\s*(,|\s+FROM)/im);
        // 物化窄行 + 外层排序的护栏不得被本次扩列破坏
        expect(sql).toMatch(/ORDER BY id\s+LIMIT 1000000/i);
        expect(sql).toMatch(/\)\s*AS t\s+ORDER BY t\.registeredAt DESC/i);
      });

      it('findOne 详情同样含自更新字段（worker 详情页与列表同口径）', async () => {
        process.env.CODE_VERSION = 'deploy-tag-2';
        prisma.worker.findUnique.mockResolvedValue(
          workerRow({
            codeVersion: 'deploy-tag-1',
            updateState: 'rolledback',
            rolledBack: true,
          }),
        );

        const view = await service.findOne('w_0000000001');

        expect(view).toMatchObject({
          codeVersion: 'deploy-tag-1',
          expectedVersion: 'deploy-tag-2',
          updateState: 'rolledback',
          rolledBack: true,
          updateAvailable: true,
        });
      });
    });
  });

  describe('M2-1 worker 空间归属与凭据下发收敛', () => {
    it('注册请求空间与既有归属不一致 → 409 WORKER_WORKSPACE_MISMATCH（不落库）', async () => {
      prisma.worker.findUnique.mockResolvedValue({ workspaceId: 'ws_a' });
      const dto = registerDto();
      dto.workspaceId = 'ws_b';

      await expect(service.register('token', dto)).rejects.toMatchObject({
        response: { code: 'WORKER_WORKSPACE_MISMATCH' },
      });
      expect(prisma.worker.upsert).not.toHaveBeenCalled();
    });

    it('有租户上下文时 broadcastCommand 只查本空间在线节点', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      const cmd = { type: 'reload-config', resourceVersion: 'v' } as never;

      await runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.broadcastCommand(cmd),
      );

      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: {
          status: { not: WORKER_STATUS.OFFLINE },
          workspaceId: 'ws_a',
        },
        select: { id: true },
      });
    });

    it('有租户上下文时定向下发按空间过滤 targetWorkerIds（拒绝发往他空间节点）', async () => {
      prisma.worker.findMany.mockResolvedValue([{ id: 'w_0000000001' }]);
      const spy = jest
        .spyOn(service, 'enqueueCommand')
        .mockImplementation(() => undefined);

      const n = await runWithTenant(
        { workspaceId: 'ws_a', mode: 'request' },
        () =>
          service.dispatchModelCredentials(
            [{ providerID: 'p', key: 'k' }],
            ['w_0000000001', 'w_other_space'],
          ),
      );

      expect(n).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        'w_0000000001',
        expect.objectContaining({ type: 'model-credentials' }),
      );
      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['w_0000000001', 'w_other_space'] },
          workspaceId: 'ws_a',
        },
        select: { id: true },
      });
    });

    it('有租户上下文时 assignWorker 候选池 = 本空间 + 系统空间共享节点', async () => {
      prisma.worker.findMany.mockResolvedValue([]);

      await runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.assignWorker({ instances: 1 }),
      );

      expect(prisma.worker.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ workspaceId: 'ws_a' }, { workspaceId: 'ws_system' }],
          }),
        }),
      );
    });

    it('无租户上下文（启动期/定时任务）保持历史全量语义', async () => {
      prisma.worker.findMany.mockResolvedValue([]);
      const cmd = { type: 'reload-config', resourceVersion: 'v' } as never;

      await service.broadcastCommand(cmd);

      expect(prisma.worker.findMany).toHaveBeenCalledWith({
        where: { status: { not: WORKER_STATUS.OFFLINE } },
        select: { id: true },
      });
    });
  });

  describe('resource metrics 心跳落库', () => {
    it('携带 metrics：按归一后的指标写 workerMetricSample，心跳仍返回成功', async () => {
      prisma.worker.findUnique.mockResolvedValue({
        id: 'w_0000000001',
        workspaceId: 'ws_default',
      });
      prisma.worker.update.mockResolvedValue({});
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 1 },
        health: 'ok',
        metrics: {
          scope: 'container',
          values: { cpu_usage_ratio: 0.5, future_metric: 3, bad: 'x' },
          sampleIntervalMs: 10000,
        },
      };
      await service.heartbeat('w_0000000001', dto);
      expect(prisma.workerMetricSample.create).toHaveBeenCalledWith({
        data: {
          workerId: 'w_0000000001',
          workspaceId: 'ws_default',
          scope: 'container',
          metrics: { cpu_usage_ratio: 0.5, future_metric: 3 },
        },
      });
    });

    it('metrics 非法或落库失败：不阻断心跳成功', async () => {
      prisma.worker.findUnique.mockResolvedValue({ id: 'w_0000000001' });
      prisma.worker.update.mockResolvedValue({});
      prisma.workerMetricSample.create.mockRejectedValue(new Error('db down'));
      const dto: HeartbeatWorkerDto = {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        metrics: { scope: 'container', values: { cpu_usage_ratio: 0.2 } },
      };
      await expect(
        service.heartbeat('w_0000000001', dto),
      ).resolves.toMatchObject({
        workerId: 'w_0000000001',
        status: WORKER_STATUS.ONLINE,
      });
      // 非法 metrics 直接跳过落库
      prisma.workerMetricSample.create.mockClear();
      await service.heartbeat('w_0000000001', {
        workerId: 'w_0000000001',
        load: { instances: 0 },
        health: 'ok',
        metrics: { scope: 'bogus', values: {} },
      });
      expect(prisma.workerMetricSample.create).not.toHaveBeenCalled();
    });
  });
});
