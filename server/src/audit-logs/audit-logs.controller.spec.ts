import { Test, TestingModule } from '@nestjs/testing';
import { AdminGuard } from '../users/admin.guard';
import { AuditLogsController } from './audit-logs.controller';
import { AuditLogsService } from './audit-logs.service';

describe('AuditLogsController', () => {
  let controller: AuditLogsController;
  let service: { findAll: jest.Mock; findOne: jest.Mock };

  beforeEach(async () => {
    service = { findAll: jest.fn(), findOne: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuditLogsController],
      providers: [{ provide: AuditLogsService, useValue: service }],
    })
      .overrideGuard(AdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(AuditLogsController);
  });

  it('findAll 委托 service（筛选参数透传）', async () => {
    const query = { category: 'worker_error', page: 1, pageSize: 20 };
    service.findAll.mockResolvedValue({ items: [], total: 0 });
    await controller.findAll(query as never);
    expect(service.findAll).toHaveBeenCalledWith(query);
  });

  it('findOne 委托 service', async () => {
    service.findOne.mockResolvedValue({ id: 'aud_1' });
    await expect(controller.findOne('aud_1')).resolves.toEqual({ id: 'aud_1' });
    expect(service.findOne).toHaveBeenCalledWith('aud_1');
  });
});
