import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { runWithTenant } from '../common/tenant/tenant-context';
import { WORKER_COMMAND_TYPES } from '../workers/workers.service';
import { PluginsService } from './plugins.service';
import { PLUGIN_ERRORS } from './plugins.constants';

function pluginRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plg_0000000001',
    workspaceId: 'ws_a',
    name: 'demo',
    description: null,
    sourceType: 'npm',
    sourceSpec: '@acme/demo@1.2.3',
    options: null,
    enabled: true,
    fileName: null,
    fileSize: null,
    fileChecksum: null,
    storageKey: null,
    createdBy: 'u_admin',
    createdAt: new Date('2026-11-30T00:00:00Z'),
    updatedAt: new Date('2026-11-30T00:00:00Z'),
    workerStates: [],
    ...overrides,
  };
}

describe('PluginsService', () => {
  let prisma: any;
  let workers: any;
  let files: any;
  let service: PluginsService;

  beforeEach(() => {
    prisma = {
      plugin: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
      },
      worker: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      pluginWorkerState: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
    };
    workers = {
      broadcastCommand: jest.fn().mockResolvedValue(1),
      enqueueCommand: jest.fn(),
    };
    files = {
      save: jest.fn(),
      read: jest.fn(),
      remove: jest.fn().mockResolvedValue(undefined),
      discard: jest.fn().mockResolvedValue(undefined),
    };
    service = new PluginsService(
      prisma,
      { nextId: jest.fn().mockResolvedValue('plg_0000000001') } as any,
      workers,
      files,
    );
  });

  it('creates npm plugin, broadcasts reload and hides storageKey', async () => {
    prisma.plugin.create.mockResolvedValue(pluginRow());
    prisma.worker.findMany.mockResolvedValue([
      {
        id: 'w_a',
        capabilities: {
          engine: 'opencode',
          engineCapabilities: { pluginSync: true },
        },
      },
      {
        id: 'w_dsh',
        capabilities: {
          engine: 'dsh',
          engineCapabilities: { pluginSync: false },
        },
      },
      { id: 'w_old', capabilities: { engine: 'opencode' } },
    ]);
    const result = await runWithTenant(
      { workspaceId: 'ws_a', mode: 'request' },
      () =>
        service.create(
          {
            name: 'demo',
            sourceType: 'npm',
            sourceSpec: '@acme/demo@1.2.3',
          },
          undefined,
          'u_admin',
        ),
    );
    expect(prisma.plugin.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceType: 'npm',
          sourceSpec: '@acme/demo@1.2.3',
          enabled: true,
        }),
      }),
    );
    expect(workers.broadcastCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: WORKER_COMMAND_TYPES.RELOAD_CONFIG }),
    );
    expect(prisma.pluginWorkerState.createMany).toHaveBeenCalledWith({
      data: [
        { pluginId: 'plg_0000000001', workerId: 'w_a', status: 'pending' },
      ],
      skipDuplicates: true,
    });
    expect(result).not.toHaveProperty('storageKey');
  });

  it('creates file plugin with checksum metadata', async () => {
    const file = {
      path: '/tmp/demo.ts',
      filename: 'demo.ts',
      originalname: 'demo.ts',
      size: 10,
    };
    files.save.mockResolvedValue({
      fileName: 'demo.ts',
      fileSize: 10,
      fileChecksum: 'a'.repeat(64),
      storageKey: '/uploads/workspaces/ws_a/demo.ts',
    });
    prisma.plugin.create.mockResolvedValue(
      pluginRow({
        sourceType: 'file',
        sourceSpec: null,
        fileName: 'demo.ts',
        fileSize: 10,
        fileChecksum: 'a'.repeat(64),
        storageKey: '/uploads/workspaces/ws_a/demo.ts',
      }),
    );
    await runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
      service.create(
        { name: 'demo', sourceType: 'file' },
        file as any,
        'u_admin',
      ),
    );
    expect(files.save).toHaveBeenCalledWith(file, 'ws_a');
    expect(prisma.plugin.create.mock.calls[0][0].data).toMatchObject({
      sourceType: 'file',
      sourceSpec: null,
      fileChecksum: 'a'.repeat(64),
    });
  });

  it('rejects duplicate name with stable code', async () => {
    prisma.plugin.findUnique.mockResolvedValue({ id: 'plg_existing' });
    await expect(
      runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.create(
          { name: 'demo', sourceType: 'npm', sourceSpec: 'demo' },
          undefined,
          'u_admin',
        ),
      ),
    ).rejects.toMatchObject({
      response: { code: PLUGIN_ERRORS.PLUGIN_NAME_EXISTS },
    });
  });

  it('worker config excludes server-only fields and adds file download path', async () => {
    prisma.worker.findUnique.mockResolvedValue({
      id: 'w_a',
      workspaceId: 'ws_a',
    });
    prisma.plugin.findMany.mockResolvedValue([
      {
        id: 'plg_0000000001',
        name: 'demo',
        description: null,
        sourceType: 'file',
        sourceSpec: null,
        options: null,
        enabled: true,
        fileName: 'demo.ts',
        fileSize: 10,
        fileChecksum: 'b'.repeat(64),
        updatedAt: new Date(),
      },
    ]);
    const result = await service.listForWorker('w_a', 'ws_a');
    expect(result.items[0].fileDownloadPath).toBe(
      '/api/v1/worker/plugins/plg_0000000001/file',
    );
    expect(result.items[0]).not.toHaveProperty('storageKey');
  });

  it('does not allow file plugin sourceSpec update', async () => {
    prisma.plugin.findUnique.mockResolvedValue(
      pluginRow({ sourceType: 'file' }),
    );
    await expect(
      runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.update('plg_0000000001', { sourceSpec: './other.ts' }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('check/update rejects file source', async () => {
    prisma.plugin.findUnique.mockResolvedValue(
      pluginRow({ sourceType: 'file' }),
    );
    await expect(
      runWithTenant({ workspaceId: 'ws_a', mode: 'request' }, () =>
        service.requestCheck('plg_0000000001'),
      ),
    ).rejects.toMatchObject({
      response: { code: PLUGIN_ERRORS.PLUGIN_OPERATION_UNSUPPORTED },
    });
  });

  it('queues plugin-check command with pluginId payload', async () => {
    prisma.plugin.findUnique.mockResolvedValue(pluginRow());
    prisma.worker.findMany.mockResolvedValue([
      {
        id: 'w_a',
        capabilities: {
          engine: 'opencode',
          engineCapabilities: { pluginSync: true },
        },
      },
      {
        id: 'w_dsh',
        capabilities: {
          engine: 'dsh',
          engineCapabilities: { pluginSync: false },
        },
      },
      { id: 'w_old', capabilities: { engine: 'opencode' } },
    ]);
    const result = await runWithTenant(
      { workspaceId: 'ws_a', mode: 'request' },
      () => service.requestCheck('plg_0000000001'),
    );
    expect(workers.enqueueCommand).toHaveBeenCalledWith(
      'w_a',
      expect.objectContaining({
        type: WORKER_COMMAND_TYPES.PLUGIN_CHECK,
        payload: { pluginId: 'plg_0000000001' },
      }),
    );
    expect(workers.enqueueCommand).not.toHaveBeenCalledWith(
      'w_dsh',
      expect.anything(),
    );
    expect(workers.enqueueCommand).not.toHaveBeenCalledWith(
      'w_old',
      expect.anything(),
    );
    expect(result.workers).toBe(1);
  });

  it('file download is scoped to worker workspace', async () => {
    prisma.worker.findUnique.mockResolvedValue({
      id: 'w_a',
      workspaceId: 'ws_a',
    });
    prisma.plugin.findFirst.mockResolvedValue(null);
    await expect(
      service.readFileForWorker('w_a', 'plg_other', 'ws_a'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(files.read).not.toHaveBeenCalled();
  });

  it('cross-workspace readOnly cannot create or dispatch commands', async () => {
    const file = {
      originalname: 'demo.ts',
      size: 10,
      buffer: Buffer.from('demo'),
    };
    await expect(
      runWithTenant(
        { workspaceId: 'ws_a', mode: 'request', readOnly: true },
        () =>
          service.create({ name: 'demo', sourceType: 'file' }, file, 'u_admin'),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(files.discard).toHaveBeenCalledWith(file);
    expect(files.save).not.toHaveBeenCalled();

    prisma.plugin.findUnique.mockResolvedValue(pluginRow());
    await expect(
      runWithTenant(
        { workspaceId: 'ws_a', mode: 'request', readOnly: true },
        () => service.requestCheck('plg_0000000001'),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(workers.enqueueCommand).not.toHaveBeenCalled();
  });

  it('global token cannot read plugins for non-default workspace', async () => {
    prisma.worker.findUnique.mockResolvedValue({
      id: 'w_a',
      workspaceId: 'ws_a',
    });
    await expect(service.listForWorker('w_a')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.plugin.findMany).not.toHaveBeenCalled();
  });

  it('space token mismatch is rejected', async () => {
    prisma.worker.findUnique.mockResolvedValue({
      id: 'w_a',
      workspaceId: 'ws_a',
    });
    await expect(service.listForWorker('w_a', 'ws_b')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('remove deletes DB row, old file and broadcasts reload', async () => {
    prisma.plugin.findUnique.mockResolvedValue(
      pluginRow({
        sourceType: 'file',
        storageKey: '/uploads/workspaces/ws_a/old.ts',
      }),
    );
    prisma.plugin.delete.mockResolvedValue({ id: 'plg_0000000001' });
    const result = await runWithTenant(
      { workspaceId: 'ws_a', mode: 'request' },
      () => service.remove('plg_0000000001'),
    );
    expect(files.remove).toHaveBeenCalledWith(
      '/uploads/workspaces/ws_a/old.ts',
      'ws_a',
    );
    expect(result).toEqual({ id: 'plg_0000000001', deleted: true });
  });
});
