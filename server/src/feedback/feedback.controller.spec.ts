import { Test, TestingModule } from '@nestjs/testing';
import { FeedbackController } from './feedback.controller';
import { FeedbackService } from './feedback.service';
import { QueryFeedbackDto, UpdateFeedbackDto } from './dto/feedback.dto';
import { AdminGuard } from '../users/admin.guard';

/**
 * 平台反馈控制器单测：薄委托层断言（service 逻辑在 feedback.service.spec.ts 覆盖）。
 * 重点：路由方法把 DTO/viewer id 正确传给 service。
 */
describe('FeedbackController', () => {
  let controller: FeedbackController;
  let service: {
    findAll: jest.Mock;
    exportCsv: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    softDelete: jest.Mock;
  };

  beforeEach(async () => {
    service = {
      findAll: jest.fn(),
      exportCsv: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      softDelete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [FeedbackController],
      providers: [{ provide: FeedbackService, useValue: service }],
    })
      // @UseGuards(AdminGuard) 在模块 compile 时即被 Nest 实例化（依赖 PrismaService）
      // → 必须 override（对齐 memories.controller.spec 模式）。
      .overrideGuard(AdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<FeedbackController>(FeedbackController);
  });

  it('findAll 委托 service（查询参数透传）', async () => {
    const query = Object.assign(new QueryFeedbackDto(), {
      status: 'new',
      page: 2,
    });
    service.findAll.mockResolvedValue({ items: [], total: 0 });

    await controller.findAll(query);

    expect(service.findAll).toHaveBeenCalledWith(query);
  });

  it('exportCsv 委托 service，并设置 CSV 下载响应头', async () => {
    const query = Object.assign(new QueryFeedbackDto(), {
      status: 'new',
      category: 'platform_tool',
    });
    service.exportCsv.mockResolvedValue('\uFEFF反馈ID\r\nfb_1\r\n');
    const res = { setHeader: jest.fn(), send: jest.fn() };

    await controller.exportCsv(query, res as never);

    expect(service.exportCsv).toHaveBeenCalledWith(query);
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/csv; charset=utf-8',
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      expect.stringMatching(
        /^attachment; filename="feedback-export-\d{14}\.csv"$/,
      ),
    );
    expect(res.send).toHaveBeenCalledWith('\uFEFF反馈ID\r\nfb_1\r\n');
  });

  it('findOne 委托 service', async () => {
    service.findOne.mockResolvedValue({ id: 'fb_1' });

    await controller.findOne('fb_1');

    expect(service.findOne).toHaveBeenCalledWith('fb_1');
  });

  it('update 委托 service 并带审核人 id（req.user.id）', async () => {
    const dto = Object.assign(new UpdateFeedbackDto(), {
      status: 'triaged',
    });
    service.update.mockResolvedValue({ id: 'fb_1' });

    await controller.update('fb_1', dto, { user: { id: 'u_admin' } } as never);

    expect(service.update).toHaveBeenCalledWith('fb_1', dto, 'u_admin');
  });

  it('remove 委托 service（软删）', async () => {
    service.softDelete.mockResolvedValue({ id: 'fb_1' });

    await controller.remove('fb_1');

    expect(service.softDelete).toHaveBeenCalledWith('fb_1');
  });
});
