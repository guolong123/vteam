import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { runWithTenant } from '../common/tenant/tenant-context';
import { SEARCH_ERRORS } from './search.constants';
import { SearchService, tokenizeSearchQuery } from './search.service';

describe('SearchService（统一检索 P0）', () => {
  const NOW = new Date('2026-12-23T10:00:00.000Z');
  const baseRow = (over: Record<string, unknown> = {}) => ({
    id: 'sd_1',
    docType: 'memory',
    docId: 'me_1',
    versionKey: '',
    chunkNo: 0,
    title: 'HPA 扩容不生效先检查 metrics-server',
    body: 'HPA 一直显示 unknown，先看 kubectl top pod 是否正常，再查 metrics-server',
    tags: ['k8s', 'HPA'],
    metadata: { level: 'team' },
    teamId: 'tm_1',
    taskId: null,
    channelId: null,
    visibility: 'team',
    roleId: null,
    status: 'active',
    updatedAt: NOW,
    sourceHash: 'h',
    ...over,
  });

  function build() {
    const prisma: any = {
      searchDoc: { findMany: jest.fn() },
      $queryRaw: jest.fn(),
      user: { findUnique: jest.fn() },
      teamUserMember: { findMany: jest.fn().mockResolvedValue([]) },
      team: { findMany: jest.fn().mockResolvedValue([]) },
      teamMember: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { prisma, service: new SearchService(prisma) };
  }

  const scope = {
    workspaceId: 'ws_default',
    visibleTeamIds: ['tm_1'],
    roleIds: [],
    isAdmin: false,
  };

  it('tokenizeSearchQuery：英文标识 + 中文二元组、去重、上限 16', () => {
    const tokens = tokenizeSearchQuery(
      'HPA 扩容不生效 context deadline exceeded apiserver',
    );
    expect(tokens).toEqual(
      expect.arrayContaining([
        'hpa',
        'context',
        'deadline',
        'exceeded',
        'apiserver',
        '扩容',
        '生效',
      ]),
    );
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(tokenizeSearchQuery('a'.repeat(0) + '测试')).toContain('测试');
    const many = tokenizeSearchQuery(
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau',
    );
    expect(many.length).toBeLessThanOrEqual(16);
  });

  it('LIKE 兜底检索：权限过滤、文档聚合、ref/snippet/link、命中原因', async () => {
    const { prisma, service } = build();
    prisma.searchDoc.findMany.mockResolvedValue([
      baseRow({
        id: 'sd_art_0',
        docType: 'artifact',
        docId: 'art_1',
        versionKey: 'v2',
        chunkNo: 0,
        title: 'HPA 扩容异常排查记录',
        body: 'metrics-server 证书过期导致 HPA 无法计算副本数',
        taskId: 't_1',
        status: 'accepted',
        metadata: { type: 'text' },
      }),
      baseRow({
        id: 'sd_art_1',
        docType: 'artifact',
        docId: 'art_1',
        versionKey: 'v2',
        chunkNo: 1,
        title: 'HPA 扩容异常排查记录',
        body: 'HPA 扩容不生效 扩容不生效 扩容不生效',
        taskId: 't_1',
        status: 'accepted',
      }),
      baseRow({ id: 'sd_mem', docId: 'me_1' }),
    ]);
    const res = await service.search(scope, {
      query: 'HPA 扩容不生效',
      limit: 5,
    });
    expect(res.lowConfidence).toBe(false);
    expect(res.results).toHaveLength(2);
    const artifact = res.results.find((r) => r.ref.type === 'artifact')!;
    expect(artifact.ref).toEqual({ type: 'artifact', id: 'art_1', version: 2 });
    expect(artifact.link).toBe('/tasks/t_1?artifact=art_1&version=2');
    expect(artifact.snippet.length).toBeLessThanOrEqual(200);
    expect(artifact.snippet).toContain('HPA');
    expect(artifact.matched).toEqual(
      expect.arrayContaining(['fulltext', 'title']),
    );
    expect(artifact.meta).toMatchObject({
      teamId: 'tm_1',
      taskId: 't_1',
      status: 'accepted',
      tags: ['k8s', 'HPA'],
    });
    const mem = res.results.find((r) => r.ref.type === 'memory')!;
    expect(mem.link).toBe('/memories?highlight=me_1');

    // 权限/范围条件进入 Prisma where（先过滤再检索）
    const where = prisma.searchDoc.findMany.mock.calls[0][0].where;
    const flattened = JSON.stringify(where);
    expect(flattened).toContain('"workspaceId":"ws_default"');
    expect(flattened).toContain('"deletedAt":null');
    expect(flattened).toContain('"visibility":"team","teamId":{"in":["tm_1"]}');
    expect(flattened).not.toContain('tm_2');
    expect(flattened).toContain('"title":{"contains":"扩容"}');
  });

  it('tags 过滤大小写不敏感且要求全部命中；多条同文档只保留一条', async () => {
    const { prisma, service } = build();
    prisma.searchDoc.findMany.mockResolvedValue([
      baseRow({
        id: 'a',
        docId: 'me_1',
        tags: ['K8s', 'HPA'],
        body: 'HPA 复盘 扩容不生效',
      }),
      baseRow({
        id: 'b',
        docId: 'me_2',
        tags: ['k8s'],
        body: 'HPA 复盘 扩容不生效',
      }),
    ]);
    const res = await service.search(scope, {
      query: 'HPA 扩容不生效',
      tags: ['hpa', 'K8S'],
    });
    expect(res.results).toHaveLength(1);
    expect(res.results[0].ref).toEqual({ type: 'memory', id: 'me_1' });
    expect(res.results[0].matched).toEqual(expect.arrayContaining(['tag']));
  });

  it('MySQL FULLTEXT 路径：调用 $queryRaw，解析 JSON 列并按聚合输出', async () => {
    const prevDb = process.env.DB_TYPE;
    process.env.DB_TYPE = 'mysql';
    try {
      const { prisma, service } = build();
      prisma.$queryRaw.mockResolvedValue([
        {
          ...baseRow({
            docType: 'artifact',
            docId: 'art_9',
            versionKey: 'v3',
            taskId: 't_9',
            status: 'accepted',
            tags: '["k8s","HPA"]',
            metadata: '{"type":"text"}',
            updatedAt: NOW,
            score: 4.2,
          }),
        },
      ]);
      const res = await service.search(scope, { query: 'HPA 扩容' });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prisma.searchDoc.findMany).not.toHaveBeenCalled();
      expect(res.results[0].ref).toEqual({
        type: 'artifact',
        id: 'art_9',
        version: 3,
      });
      expect(res.results[0].meta.tags).toEqual(['k8s', 'HPA']);
      expect(res.results[0].score).toBeGreaterThan(0);
    } finally {
      process.env.DB_TYPE = prevDb;
    }
  });

  it('MySQL FULLTEXT 抛错 → 自动落 LIKE 兜底', async () => {
    const prevDb = process.env.DB_TYPE;
    process.env.DB_TYPE = 'mysql';
    try {
      const { prisma, service } = build();
      prisma.$queryRaw.mockRejectedValue(new Error('no fulltext index'));
      prisma.searchDoc.findMany.mockResolvedValue([baseRow()]);
      const res = await service.search(scope, { query: 'HPA 扩容' });
      expect(res.results).toHaveLength(1);
      expect(prisma.searchDoc.findMany).toHaveBeenCalled();
    } finally {
      process.env.DB_TYPE = prevDb;
    }
  });

  it('无命中 → lowConfidence=true + 空结果', async () => {
    const { prisma, service } = build();
    prisma.searchDoc.findMany.mockResolvedValue([]);
    const res = await service.search(scope, { query: '不存在的报错 xyz' });
    expect(res).toMatchObject({ lowConfidence: true, results: [] });
  });

  it('参数与越权校验：空 query/非法 type/非法 limit/不可见 teamId', async () => {
    const { prisma, service } = build();
    await expect(
      service.search(scope, { query: '   ' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.search(scope, { query: 'x', types: ['unknown'] }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: SEARCH_ERRORS.TYPE_INVALID }),
    });
    await expect(
      service.search(scope, { query: 'x', limit: 99 }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: SEARCH_ERRORS.LIMIT_INVALID }),
    });
    await expect(
      service.search(scope, { query: 'x', teamId: 'tm_2' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // 管理员可跨团队筛选
    prisma.searchDoc.findMany.mockResolvedValue([]);
    await expect(
      service.search(
        { workspaceId: 'ws_default', visibleTeamIds: [], isAdmin: true },
        { query: 'x', teamId: 'tm_2' },
      ),
    ).resolves.toMatchObject({ results: [] });
  });

  it('resolveAgentScope：席位/成员 → 可见团队 + 岗位；无团队归属 fail-closed', async () => {
    const { prisma, service } = build();
    prisma.teamMember.findMany.mockResolvedValue([
      { id: 'tmm_1', teamId: 'tm_1', roleId: 'ar_dev', memberId: 'mbr_1' },
      { id: 'tmm_2', teamId: 'tm_2', roleId: null, memberId: 'mbr_1' },
    ]);
    const s = await service.resolveAgentScope('mbr_1', 'ws_x');
    expect(s).toEqual({
      workspaceId: 'ws_x',
      visibleTeamIds: ['tm_1', 'tm_2'],
      roleIds: ['ar_dev'],
      isAdmin: false,
    });
    expect(prisma.teamMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { memberId: 'mbr_1' } }),
    );

    prisma.teamMember.findMany.mockResolvedValue([]);
    await expect(
      service.resolveAgentScope('tmm_ghost', 'ws_x'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: SEARCH_ERRORS.CALLER_FORBIDDEN,
      }),
    });
  });

  it('searchForUser：非管理员限定自己加入的当前空间团队；管理员全空间', async () => {
    const { prisma, service } = build();
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: {} },
    });
    prisma.teamUserMember.findMany.mockResolvedValue([
      { teamId: 'tm_1' },
      { teamId: 'tm_foreign' },
    ]);
    prisma.team.findMany.mockResolvedValue([{ id: 'tm_1' }]);
    prisma.searchDoc.findMany.mockResolvedValue([]);
    await runWithTenant({ workspaceId: 'ws_x', mode: 'request' }, () =>
      service.searchForUser('u_1', { query: 'HPA 扩容' }),
    );
    const where1 = JSON.stringify(
      prisma.searchDoc.findMany.mock.calls[0][0].where,
    );
    expect(where1).toContain('"teamId":{"in":["tm_1"]}');
    expect(where1).not.toContain('tm_foreign');
    expect(where1).toContain('"workspaceId":"ws_x"');

    // 管理员：不需要团队成员关系，可见团队/岗位投影（仍限定当前空间）
    prisma.searchDoc.findMany.mockClear();
    prisma.teamUserMember.findMany.mockClear();
    prisma.user.findUnique.mockResolvedValue({
      enabled: true,
      role: { permissions: { all: true } },
    });
    prisma.searchDoc.findMany.mockResolvedValue([]);
    await runWithTenant({ workspaceId: 'ws_x', mode: 'request' }, () =>
      service.searchForUser('u_admin', { query: 'HPA 扩容' }),
    );
    expect(prisma.teamUserMember.findMany).not.toHaveBeenCalled();
    const where2 = JSON.stringify(
      prisma.searchDoc.findMany.mock.calls[0][0].where,
    );
    expect(where2).toContain('"visibility":{"in":["team","role"]}');
    expect(where2).toContain('"workspaceId":"ws_x"');
  });
});
