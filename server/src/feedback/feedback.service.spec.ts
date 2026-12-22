import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { IdGeneratorService } from '../common/id-generator';
import { PrismaService } from '../prisma/prisma.service';
import { FeedbackService } from './feedback.service';
import {
  FEEDBACK_ERRORS,
  computeFeedbackDedupeKey,
  normalizeFeedbackTitle,
} from './feedback.constants';

/**
 * 平台反馈服务单测（platform-feedback）：
 * - report：字段校验 / dedupeKey 活跃期查重（命中返 duplicate 不新建）/ 落库；
 * - findAll：软删三态 + 过滤组合；
 * - update：状态机显式迁移表（非法 409）+ duplicate 引用校验 + 空请求体 400；
 * - softDelete：软删 + 404 口径；
 * - onModuleInit：fb_ 前缀续号（resyncIdPrefix）。
 */
describe('FeedbackService', () => {
  let service: FeedbackService;
  let idGen: { nextId: jest.Mock; seed: jest.Mock };
  let prisma: {
    feedback: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };

  /** 一条活跃期（new）既有反馈行（查重命中用）。 */
  const existingRow = {
    id: 'fb_0000000001',
    title: '既有反馈',
    status: 'new',
    createdAt: new Date('2026-12-01T00:00:00Z'),
  };

  const validInput = {
    category: 'platform_tool',
    target: 'vteam_memory',
    severity: 'minor',
    title: 'vteam_memory 报错信息看不懂',
    content:
      '现象：调用报错 code=MEMORY_LEVEL_INVALID；复现：level=task；期望：提示合法取值',
  };

  beforeEach(async () => {
    idGen = {
      nextId: jest.fn().mockResolvedValue('fb_0000000002'),
      seed: jest.fn(),
    };
    prisma = {
      feedback: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: data.id, ...data }),
          ),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: 'fb_0000000001', ...data }),
          ),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeedbackService,
        { provide: PrismaService, useValue: prisma },
        { provide: IdGeneratorService, useValue: idGen },
      ],
    }).compile();

    service = module.get<FeedbackService>(FeedbackService);
  });

  describe('onModuleInit（fb_ 前缀续号）', () => {
    it('库内已有 fb_<数字> 最大 id 时对齐序号', async () => {
      prisma.feedback.findMany.mockResolvedValue([
        { id: 'fb_0000000042' },
        { id: 'fb_builtin_x' },
      ]);

      await service.onModuleInit();

      expect(prisma.feedback.findMany).toHaveBeenCalledWith({
        where: { id: { startsWith: 'fb_' } },
        select: { id: true },
      });
      expect(idGen.seed).toHaveBeenCalledWith('fb', 42);
    });

    it('空表不 seed（维持计数器初始态）', async () => {
      prisma.feedback.findMany.mockResolvedValue([]);

      await service.onModuleInit();

      expect(idGen.seed).not.toHaveBeenCalled();
    });
  });

  describe('report（上报 + 去重）', () => {
    it('正常上报：dedupeKey 落库、返回 created', async () => {
      const result = await service.report(validInput);

      expect(result.status).toBe('created');
      expect(result.feedbackId).toBe('fb_0000000002');
      expect(prisma.feedback.create).toHaveBeenCalledTimes(1);
      const data = prisma.feedback.create.mock.calls[0][0].data;
      expect(data.id).toBe('fb_0000000002');
      expect(data.category).toBe('platform_tool');
      expect(data.target).toBe('vteam_memory');
      expect(data.severity).toBe('minor');
      expect(data.dedupeKey).toBe(
        computeFeedbackDedupeKey(
          'platform_tool',
          'vteam_memory',
          validInput.title,
        ),
      );
      expect(data.sourceType).toBe('agent');
    });

    it('severity 缺省为 minor', async () => {
      await service.report({ ...validInput, severity: undefined });

      const data = prisma.feedback.create.mock.calls[0][0].data;
      expect(data.severity).toBe('minor');
    });

    it('查重命中（活跃期同 dedupeKey）：返回 duplicate 不新建', async () => {
      prisma.feedback.findFirst.mockResolvedValue(existingRow);

      const result = await service.report(validInput);

      expect(result.status).toBe('duplicate');
      expect(result.feedbackId).toBe('fb_0000000001');
      expect(result.existing).toMatchObject({
        id: 'fb_0000000001',
        status: 'new',
      });
      expect(prisma.feedback.create).not.toHaveBeenCalled();
      // 查重条件：活跃期状态集 + 未软删
      const where = prisma.feedback.findFirst.mock.calls[0][0].where;
      expect(where.deletedAt).toBeNull();
      expect(where.status).toEqual(
        expect.objectContaining({ in: ['new', 'triaged', 'accepted'] }),
      );
    });

    it('非法 category → 400 FEEDBACK_FIELD_INVALID', async () => {
      await expect(
        service.report({ ...validInput, category: 'not_a_category' }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID },
      });
      expect(prisma.feedback.create).not.toHaveBeenCalled();
    });

    it('非法 severity → 400', async () => {
      await expect(
        service.report({ ...validInput, severity: 'critical' }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID },
      });
    });

    it('空 title / 空 content → 400', async () => {
      await expect(
        service.report({ ...validInput, title: '  ' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.report({ ...validInput, content: '' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('evidence 超限 → 400；evidence 字符串正常落库', async () => {
      await expect(
        service.report({ ...validInput, evidence: 'x'.repeat(8001) }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_FIELD_INVALID },
      });

      await service.report({ ...validInput, evidence: 'Error: boom' });
      const data = prisma.feedback.create.mock.calls[0][0].data;
      expect(data.evidence).toBe('Error: boom');
    });

    it('溯源上下文原样落库（软关联，不校验归属）', async () => {
      await service.report({
        ...validInput,
        taskId: 't_1',
        teamId: 'tm_1',
        sessionId: 's_1',
        createdBy: 'tmm_dev',
        sourceAgentId: 'a_dev',
        sourceInstanceId: 'tmm_dev',
      });

      const data = prisma.feedback.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        taskId: 't_1',
        teamId: 'tm_1',
        sessionId: 's_1',
        createdBy: 'tmm_dev',
        sourceAgentId: 'a_dev',
        sourceInstanceId: 'tmm_dev',
      });
    });
  });

  describe('exportCsv（导出）', () => {
    it('复用筛选条件且不分页（findMany 无 skip/take），输出中文标签 + BOM + 转义', async () => {
      prisma.feedback.findMany.mockResolvedValue([
        {
          id: 'fb_0000000001',
          category: 'platform_tool',
          target: 'vteam_memory',
          severity: 'blocker',
          status: 'new',
          title: '标题含,逗号和"引号"',
          content: '第一行\n第二行',
          evidence: { code: 'E1' },
          teamId: 'tm_1',
          taskId: null,
          sessionId: null,
          createdBy: 'tmm_1',
          sourceType: 'agent',
          sourceAgentId: 'a_dev',
          sourceInstanceId: 'tmm_1',
          duplicateOf: null,
          reviewNote: '=SUM(A1:A2)',
          reviewedBy: null,
          reviewedAt: null,
          deletedAt: null,
          createdAt: new Date('2026-12-22T01:00:00.000Z'),
          updatedAt: new Date('2026-12-22T02:00:00.000Z'),
        },
      ]);

      const csv = await service.exportCsv({
        status: 'new',
        category: 'platform_tool',
        page: 2,
        pageSize: 10,
      });

      const call = prisma.feedback.findMany.mock.calls[0][0];
      expect(call.where).toMatchObject({
        status: 'new',
        category: 'platform_tool',
        deletedAt: null,
      });
      expect(call.skip).toBeUndefined();
      expect(call.take).toBeUndefined();

      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('反馈ID,类别,对象,严重度,状态,标题,正文');
      expect(csv).toContain('平台工具');
      expect(csv).toContain('阻塞');
      expect(csv).toContain('新上报');
      expect(csv).toContain('"标题含,逗号和""引号"""');
      expect(csv).toContain('"第一行\n第二行"');
      expect(csv).toContain("'=SUM(A1:A2)");
      expect(csv).toContain('"{""code"":""E1""}"');
      expect(csv).toContain('2026-12-22T01:00:00.000Z');
      expect(csv.endsWith('\r\n')).toBe(true);
    });

    it('空结果也输出表头（可直接下载打开）', async () => {
      prisma.feedback.findMany.mockResolvedValue([]);
      const csv = await service.exportCsv({});
      const lines = csv.replace('\uFEFF', '').trimEnd().split('\r\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('反馈ID');
    });
  });

  describe('findAll（列表过滤）', () => {
    it('默认只看活跃行（deletedAt=null）+ 分页', async () => {
      prisma.feedback.findMany.mockResolvedValue([existingRow]);
      prisma.feedback.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, pageSize: 20 });

      expect(result.total).toBe(1);
      const where = prisma.feedback.findMany.mock.calls[0][0].where;
      expect(where.deletedAt).toBeNull();
    });

    it('deleted=true 只看已软删行', async () => {
      await service.findAll({ deleted: true });

      const where = prisma.feedback.findMany.mock.calls[0][0].where;
      expect(where.deletedAt).toEqual({ not: null });
    });

    it('status/category/severity/taskId 过滤 + target/query 模糊组合', async () => {
      await service.findAll({
        status: 'new',
        category: 'platform_tool',
        severity: 'blocker',
        taskId: 't_1',
        target: 'memory',
        query: '报错',
      });

      const where = prisma.feedback.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        status: 'new',
        category: 'platform_tool',
        severity: 'blocker',
        taskId: 't_1',
        target: { contains: 'memory' },
      });
      expect(where.OR).toEqual([
        { title: { contains: '报错' } },
        { content: { contains: '报错' } },
      ]);
    });
  });

  describe('findOne（详情）', () => {
    it('存在 → 返回行（含已软删）', async () => {
      prisma.feedback.findUnique.mockResolvedValue(existingRow);

      const result = await service.findOne('fb_0000000001');

      expect(result).toBe(existingRow);
    });

    it('不存在 → 404 FEEDBACK_NOT_FOUND', async () => {
      await expect(service.findOne('fb_nope')).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_NOT_FOUND },
      });
    });
  });

  describe('update（审核流转）', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      id: 'fb_0000000001',
      status: 'new',
      duplicateOf: null,
      deletedAt: null,
      ...over,
    });

    it('new → triaged 合法流转 + 记审核人', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await service.update('fb_0000000001', { status: 'triaged' }, 'u_admin');

      const data = prisma.feedback.update.mock.calls[0][0].data;
      expect(data.status).toBe('triaged');
      expect(data.reviewedBy).toBe('u_admin');
      expect(data.reviewedAt).toBeInstanceOf(Date);
    });

    it('new → fixed 非法流转 → 409 FEEDBACK_TRANSITION_INVALID', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await expect(
        service.update('fb_0000000001', { status: 'fixed' }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_TRANSITION_INVALID },
      });
    });

    it('同值流转（new → new）幂等放行', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await service.update('fb_0000000001', { status: 'new' });

      const data = prisma.feedback.update.mock.calls[0][0].data;
      expect(data.status).toBeUndefined();
    });

    it('空请求体 → 400 FEEDBACK_UPDATE_EMPTY', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await expect(service.update('fb_0000000001', {})).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_UPDATE_EMPTY },
      });
    });

    it('duplicate 缺 duplicateOf → 400 FEEDBACK_DUPLICATE_REF_INVALID', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await expect(
        service.update('fb_0000000001', { status: 'duplicate' }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID },
      });
    });

    it('duplicateOf 指向自身 → 400', async () => {
      prisma.feedback.findUnique.mockResolvedValue(row());

      await expect(
        service.update('fb_0000000001', {
          status: 'duplicate',
          duplicateOf: 'fb_0000000001',
        }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID },
      });
    });

    it('duplicateOf 指向不存在/已软删 → 400', async () => {
      prisma.feedback.findUnique.mockImplementation(({ where }) =>
        where.id === 'fb_0000000001'
          ? Promise.resolve(row())
          : Promise.resolve({ id: where.id, deletedAt: new Date() }),
      );

      await expect(
        service.update('fb_0000000001', {
          status: 'duplicate',
          duplicateOf: 'fb_0000000002',
        }),
      ).rejects.toMatchObject({
        response: { code: FEEDBACK_ERRORS.FEEDBACK_DUPLICATE_REF_INVALID },
      });
    });

    it('duplicate + 有效 duplicateOf → 落库并记审核', async () => {
      prisma.feedback.findUnique.mockImplementation(({ where }) =>
        where.id === 'fb_0000000001'
          ? Promise.resolve(row())
          : Promise.resolve({ id: where.id, deletedAt: null }),
      );

      await service.update(
        'fb_0000000001',
        { status: 'duplicate', duplicateOf: 'fb_0000000009' },
        'u_admin',
      );

      const data = prisma.feedback.update.mock.calls[0][0].data;
      expect(data.status).toBe('duplicate');
      expect(data.duplicateOf).toBe('fb_0000000009');
      expect(data.reviewedBy).toBe('u_admin');
    });

    it('目标行已软删/不存在 → 404', async () => {
      await expect(
        service.update('fb_nope', { status: 'triaged' }),
      ).rejects.toBeInstanceOf(NotFoundException);

      prisma.feedback.findUnique.mockResolvedValue(
        row({ deletedAt: new Date() }),
      );
      await expect(
        service.update('fb_0000000001', { status: 'triaged' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('softDelete', () => {
    it('正常软删（deletedAt=now）', async () => {
      prisma.feedback.findUnique.mockResolvedValue({
        id: 'fb_0000000001',
        deletedAt: null,
      });

      await service.softDelete('fb_0000000001');

      const data = prisma.feedback.update.mock.calls[0][0].data;
      expect(data.deletedAt).toBeInstanceOf(Date);
    });

    it('不存在/已软删 → 404', async () => {
      await expect(service.softDelete('fb_nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      prisma.feedback.findUnique.mockResolvedValue({
        id: 'fb_0000000001',
        deletedAt: new Date(),
      });
      await expect(service.softDelete('fb_0000000001')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('normalizeFeedbackTitle / computeFeedbackDedupeKey', () => {
    it('标题归一化：大小写/空白/尾标点折叠', () => {
      expect(normalizeFeedbackTitle('  Memory Save 报错!!  ')).toBe(
        'memory save 报错',
      );
      expect(normalizeFeedbackTitle('A\tB\nC')).toBe('a b c');
    });

    it('dedupeKey：category/target/title 任一不同 → 键不同', () => {
      const base = computeFeedbackDedupeKey('platform_tool', 'x', 't');
      expect(computeFeedbackDedupeKey('platform_tool', 'y', 't')).not.toBe(
        base,
      );
      expect(computeFeedbackDedupeKey('model', 'x', 't')).not.toBe(base);
      expect(computeFeedbackDedupeKey('platform_tool', 'x', 't 2')).not.toBe(
        base,
      );
      // 大小写/空白差异 → 键相同（归一化吸收）
      expect(computeFeedbackDedupeKey('platform_tool', 'x', 'T!')).toBe(
        computeFeedbackDedupeKey('platform_tool', 'x', 't'),
      );
    });
  });
});
