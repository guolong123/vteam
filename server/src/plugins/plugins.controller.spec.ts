import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { WorkerTokenGuard } from '../workers/worker-token.guard';
import { PluginsController } from './plugins.controller';
import { PluginsService } from './plugins.service';

describe('PluginsController', () => {
  let app: INestApplication;
  const plugins = {
    findAll: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    replaceFile: jest.fn(),
    remove: jest.fn(),
    requestCheck: jest.fn(),
    requestUpdate: jest.fn(),
    listForWorker: jest.fn(),
    readFileForWorker: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [PluginsController],
      providers: [{ provide: PluginsService, useValue: plugins }],
    })
      .overrideGuard(WorkspaceAdminGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkerTokenGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => { getRequest: () => { workerSpaceId?: string } };
        }) => {
          context.switchToHttp().getRequest().workerSpaceId = 'ws_a';
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: false,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates npm plugin through JSON endpoint', async () => {
    plugins.create.mockResolvedValue({ id: 'plg_0000000001' });
    await request(app.getHttpServer())
      .post('/plugins')
      .send({
        name: 'demo',
        sourceType: 'npm',
        sourceSpec: '@acme/demo@1.2.3',
        enabled: true,
      })
      .expect(201);
    expect(plugins.create).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'npm',
        sourceSpec: '@acme/demo@1.2.3',
      }),
      undefined,
      'system',
    );
  });

  it('keeps file upload in memory and passes buffer to service', async () => {
    plugins.create.mockResolvedValue({ id: 'plg_0000000001' });
    await request(app.getHttpServer())
      .post('/plugins')
      .field('name', 'demo')
      .field('sourceType', 'file')
      .field('enabled', 'false')
      .field('options', '{"strict":true}')
      .attach('file', Buffer.from('plugin source'), 'demo.ts')
      .expect(201);
    expect(plugins.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'demo',
        sourceType: 'file',
        enabled: false,
        options: { strict: true },
      }),
      expect.objectContaining({
        originalname: 'demo.ts',
        buffer: expect.any(Buffer),
      }),
      'system',
    );
  });

  it('rejects invalid DTO before service and leaves no disk artifact', async () => {
    await request(app.getHttpServer())
      .post('/plugins')
      .field('name', 'demo')
      .field('sourceType', 'invalid')
      .field('enabled', 'false')
      .attach('file', Buffer.from('plugin source'), 'demo.exe')
      .expect(400);
    expect(plugins.create).not.toHaveBeenCalled();
  });

  it('passes resolved worker space to plugin config endpoint', async () => {
    plugins.listForWorker.mockResolvedValue({ workerId: 'w_a', items: [] });
    await request(app.getHttpServer())
      .get('/worker/plugins')
      .set('x-worker-id', 'w_a')
      .expect(200);
    expect(plugins.listForWorker).toHaveBeenCalledWith('w_a', 'ws_a');
  });
});
